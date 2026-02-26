
# Load necessary libraries
library(xml2)
library(dplyr)
library(tidyr)
library(readr)
library(here)
library(stringr)

# ─────────────────────────────────────────────────────────────────────────────
# 1. PARSE THE XML FILE
# ─────────────────────────────────────────────────────────────────────────────
xml_data   <- read_xml(here::here("Data", "MBS-XML-20260301-version 2.XML"))
items_node <- xml_find_all(xml_data, ".//Data")

# Extract all fields needed for the billing tool, including the three fee tiers
# (ScheduleFee, Benefit85, Benefit75) and the EMSN fixed cap used for Safety Net
# out-of-pocket calculations.
mbs_base <- data.frame(
  ItemNum        = xml_text(xml_find_first(items_node, ".//ItemNum")),
  ScheduleFee    = as.numeric(xml_text(xml_find_first(items_node, ".//ScheduleFee"))),
  Benefit75      = as.numeric(xml_text(xml_find_first(items_node, ".//Benefit75"))),
  Benefit85      = as.numeric(xml_text(xml_find_first(items_node, ".//Benefit85"))),
  # BenefitType: "B" = 85% benefit only; "C" = patient can choose 75% or 85%
  BenefitType    = xml_text(xml_find_first(items_node, ".//BenefitType")),
  # EMSNCap type and fixed cap are used to calculate Safety Net top-up rebate
  EMSN_Cap_Type  = xml_text(xml_find_first(items_node, ".//EMSNCap")),
  EMSN_Fixed_Cap = as.numeric(xml_text(xml_find_first(items_node, ".//EMSNFixedCapAmount"))),
  Description    = xml_text(xml_find_first(items_node, ".//Description")),
  Category       = xml_text(xml_find_first(items_node, ".//Category")),
  Group          = xml_text(xml_find_first(items_node, ".//Group")),
  stringsAsFactors = FALSE
)

# ─────────────────────────────────────────────────────────────────────────────
# 2. LOAD THE IMAP FILE (human-readable group/subgroup labels)
# ─────────────────────────────────────────────────────────────────────────────
imap_data <- read_delim(
  here::here("Data", "20260301_MBSONLINE_IMAP.txt"),
  delim = "\t",
  quote = "",
  show_col_types = FALSE
) %>%
  select(ITEM, CATEGORY_DESC, GROUP_DESC, SUBGROUP_DESC, SUBHEADING_DESC) %>%
  distinct()

# ─────────────────────────────────────────────────────────────────────────────
# 3. FILTER TO T4 (OBSTETRICS) ONLY, JOIN, AND ENRICH
# ─────────────────────────────────────────────────────────────────────────────
# Group T4 is the authoritative obstetrics group — 51 items as of March 2026.
# The previous filter also caught Category 1 items via keyword matching, but
# those items (e.g. telehealth sexual health codes) explicitly *exclude*
# antenatal care in their descriptions. T4 only is clean and correct.
obstetrics_tool_data <- mbs_base %>%
  filter(Group == "T4") %>%
  inner_join(imap_data, by = c("ItemNum" = "ITEM")) %>%
  mutate(
    # ── JOURNEY STAGE ──────────────────────────────────────────────────────
    # Classify each item into the stage of care at which it is typically billed.
    # Patterns are ordered from most-specific to most-general.
    #
    # Qualifying-language principle: a stage keyword can appear in a description
    # in a *negating or referential* context that does not indicate the item belongs
    # to that stage. Two-condition approach is used to guard against these:
    #   str_detect(positive_kw) & !str_detect(negating_phrase) ~ stage
    #
    # Known cases handled below:
    #   • 16404: "initial attendance" appears in "after the initial attendance"
    #     (item is a subsequent obstetric consultation, not the initial booking)
    #   • 16502: "labour" appears in "threatened premature labour treated by bed
    #     rest only or oral medication" (conservative inpatient antenatal mgmt,
    #     not intrapartum care — stays antenatal)
    #   • 16508/16533 remain delivery: "ruptured membranes" + "intravenous therapy"
    #     are peri-delivery interventions, not conservative antenatal management
    #
    # Ordering note: postnatal attendance items are checked BEFORE delivery.
    # Delivery items like 16519 mention "post-partum care for 5 days" incidentally,
    # but postnatal attendance items (16407/16408 and 91xxx equivalents) also
    # contain "after the birth" — so bare "birth" is too broad for delivery.
    # Solution: match postnatal by "postnatal.*attendance" first, then use the
    # more specific "vaginal birth" (not bare "birth") in the delivery pattern.
    journey_stage = case_when(
      # initial_booking: exclude items where "initial attendance" is referenced
      # in the context of "after the initial attendance" (i.e. subsequent visits)
      str_detect(Description, regex("initial attendance", ignore_case = TRUE)) &
        !str_detect(Description, regex("after the initial attendance", ignore_case = TRUE))
        ~ "initial_booking",
      str_detect(Description, regex("planning and management", ignore_case = TRUE))
        ~ "planning_management",
      str_detect(Description, regex("pregnancy loss", ignore_case = TRUE))
        ~ "pregnancy_loss",
      # Fetal diagnostic and therapeutic procedures — specialised antenatal interventions
      str_detect(Description, regex(
        "amniocentesis|chorionic villus|fetal blood|feto.amniotic|fetal intravascular|fetal intraperitoneal|amnioinfusion|fetal fluid",
        ignore_case = TRUE
      )) ~ "antenatal_intervention",
      # Postnatal attendance items — checked before delivery to prevent false positives
      # from postnatal items that reference "the birth" in their eligibility criteria
      str_detect(Description, regex(
        "postnatal.*attendance|postnatal professional|postpartum haemorrhage|post-partum haemorrhage",
        ignore_case = TRUE
      )) ~ "postnatal",
      # Delivery and intrapartum complications.
      # Exclude "threatened premature labour treated by bed rest/oral medication"
      # (conservative antenatal management) — those items fall through to antenatal.
      str_detect(Description, regex(
        "labour|caesarean|cesarean|induction|vaginal birth|laceration|inversion of the uterus|third degree tear|evacuation.*retained|retained.*conception",
        ignore_case = TRUE
      )) &
        !str_detect(Description, regex(
          "threatened premature labour treated by bed rest|threatened premature labour treated by oral",
          ignore_case = TRUE
        )) ~ "delivery",
      # General antenatal — includes subsequent specialist consultations ("after the
      # initial attendance") and conservative antenatal admissions that fall through
      # from delivery above
      str_detect(Description, regex(
        "antenatal|antepartum|cervix|pre-eclampsia|eclampsia|after the initial attendance",
        ignore_case = TRUE
      )) ~ "antenatal",
      TRUE ~ "other"
    ),

    # ── FREQUENCY LIMIT ────────────────────────────────────────────────────
    # Extract explicit per-pregnancy visit caps stated in the description.
    # NA = no explicit cap in the description text (general MBS rules still apply).
    #
    # Patterns covered:
    #   1. "once [only] (per|for|in) [a|the|each] pregnancy"  → 1
    #   2. "payable once [only] (per|for) [a] pregnancy"      → 1
    #   3. "N times for a pregnancy"                          → N
    #   4. "maximum of N (services|times|ECVs) per pregnancy" → N
    frequency_per_pregnancy = case_when(
      str_detect(Description, regex(
        "once (?:only )?(?:per|for|in) (?:a |the |each )?pregnancy|payable once (?:only )?(?:per|for) (?:a )?pregnancy",
        ignore_case = TRUE
      )) ~ 1L,
      !is.na(str_extract(Description, regex(
        "\\d+(?= times? for a pregnancy)", ignore_case = TRUE
      ))) ~ as.integer(str_extract(Description, regex(
        "\\d+(?= times? for a pregnancy)", ignore_case = TRUE
      ))),
      str_detect(Description, regex(
        "maximum of \\d+ (?:services?|times?|\\w+s?) per pregnancy",
        ignore_case = TRUE
      )) ~ as.integer(str_match(Description, regex(
        "maximum of (\\d+) (?:services?|times?|\\w+s?) per pregnancy",
        ignore_case = TRUE
      ))[, 2]),
      TRUE ~ NA_integer_
    ),

    # ── TIMING FLAGS ───────────────────────────────────────────────────────
    is_28_weeks_plus = str_detect(Description, regex("28 weeks", ignore_case = TRUE)),
    is_initial       = str_detect(Description, regex("initial", ignore_case = TRUE)),
    is_postnatal     = str_detect(Description, regex("postnatal|post-partum|postpartum", ignore_case = TRUE)),

    # ── COMPLEXITY & MODE FLAGS ────────────────────────────────────────────
    is_complex    = str_detect(Description, regex(
      "complicated|complication|haemorrhage|special measures|high risk",
      ignore_case = TRUE
    )),
    is_caesarean  = str_detect(Description, regex("caesarean|cesarean", ignore_case = TRUE)),
    is_multiples  = str_detect(Description, regex("multiple|twins|each additional", ignore_case = TRUE)),

    # ── PROVIDER TYPE ──────────────────────────────────────────────────────
    # Single categorical derived from explicit provider language in the description.
    # Items with no provider named ("any_medical_practitioner") can be claimed by
    # any MP providing obstetric care — the MBS relies on hospital credentialing,
    # not billing restrictions, for procedural items.
    #
    # Key distinction: "transferred by a participating midwife" means the midwife
    # is the *referrer*, not the *claimant* — those items stay any_medical_practitioner.
    provider_type = case_when(
      str_detect(Description, regex("specialist in the practice", ignore_case = TRUE))
        ~ "specialist_only",
      str_detect(Description, regex("obstetrician or general practitioner", ignore_case = TRUE))
        ~ "obstetrician_or_gp",
      str_detect(Description, regex("midwife", ignore_case = TRUE)) &
        !str_detect(Description, regex("transferred by a participating midwife", ignore_case = TRUE))
        ~ "midwife",
      str_detect(Description, regex("by a practitioner|by the practitioner", ignore_case = TRUE))
        ~ "any_practitioner",
      TRUE ~ "any_medical_practitioner"
    ),

    # ── SETTING FLAGS ──────────────────────────────────────────────────────
    requires_hospital = str_detect(Description, regex("admitted|admitted patient", ignore_case = TRUE)),
    is_telehealth     = str_detect(Description, regex("video|phone attendance|telehealth", ignore_case = TRUE)),

    # ── DURATION FLAG ──────────────────────────────────────────────────────
    is_time_restricted = str_detect(Description, regex("minutes", ignore_case = TRUE))
  )

# ─────────────────────────────────────────────────────────────────────────────
# 4. VALIDATION
# Stops with an informative error on hard failures; prints a summary on pass.
# Run this section after every data refresh to catch join regressions.
# ─────────────────────────────────────────────────────────────────────────────

# -- 4a. Source counts --------------------------------------------------------
# How many T4 items exist in the XML before the join?
n_xml_t4 <- mbs_base %>% filter(Group == "T4") %>% nrow()

# How many T4 items appear in the IMAP (the right-hand side of the join)?
n_imap_t4 <- imap_data %>%
  semi_join(mbs_base %>% filter(Group == "T4"), by = c("ITEM" = "ItemNum")) %>%
  nrow()

# -- 4b. Hard checks — stop() on failure -------------------------------------

# All T4 XML items must survive the inner_join. If any are missing it means
# their item number isn't present in the IMAP file.
missing_from_imap <- mbs_base %>%
  filter(Group == "T4") %>%
  anti_join(imap_data, by = c("ItemNum" = "ITEM")) %>%
  pull(ItemNum)

if (length(missing_from_imap) > 0) {
  stop(
    "JOIN FAILURE: ", length(missing_from_imap), " T4 item(s) not found in IMAP — ",
    "they will be silently dropped by inner_join.\n",
    "Missing: ", paste(missing_from_imap, collapse = ", ")
  )
}

# No item should appear more than once (IMAP duplicates would fan out rows).
duplicated_items <- obstetrics_tool_data %>%
  count(ItemNum) %>%
  filter(n > 1)

if (nrow(duplicated_items) > 0) {
  stop(
    "DUPLICATE ROWS: ", nrow(duplicated_items), " item(s) appear more than once. ",
    "The IMAP join is fanning out. Items: ",
    paste(duplicated_items$ItemNum, collapse = ", ")
  )
}

# Every item must have a ScheduleFee — NA here means the XML parse is broken.
fee_missing <- obstetrics_tool_data %>% filter(is.na(ScheduleFee)) %>% pull(ItemNum)
if (length(fee_missing) > 0) {
  stop("MISSING FEE: ScheduleFee is NA for items: ", paste(fee_missing, collapse = ", "))
}

# No items should fall through to journey_stage = "other".
unclassified <- obstetrics_tool_data %>% filter(journey_stage == "other") %>% pull(ItemNum)
if (length(unclassified) > 0) {
  stop(
    "UNCLASSIFIED ITEMS: ", length(unclassified),
    " item(s) have journey_stage = 'other': ", paste(unclassified, collapse = ", ")
  )
}

# Spot-check known anchor items — if these change, the MBS schedule has been
# updated and all classifications should be reviewed.
anchors <- list(
  list(item = "16590", stage = "planning_management", fee = 434.85),
  list(item = "16519", stage = "delivery",            fee = 809.55),
  list(item = "16401", stage = "initial_booking",     fee = 99.75),
  list(item = "16400", stage = "antenatal",           fee = 31.80)
)

for (a in anchors) {
  row <- obstetrics_tool_data %>% filter(ItemNum == a$item)
  if (nrow(row) == 0) stop("ANCHOR MISSING: item ", a$item, " not found in output.")
  if (row$journey_stage != a$stage) {
    stop("ANCHOR STAGE WRONG: item ", a$item,
         " expected '", a$stage, "' got '", row$journey_stage, "'")
  }
  if (abs(row$ScheduleFee - a$fee) > 0.10) {
    warning("FEE CHANGE: item ", a$item, " expected $", a$fee,
            " but got $", row$ScheduleFee,
            " — MBS schedule may have been updated.")
  }
}

# -- 4c. Informational checks — warn, don't stop -----------------------------

# SUBGROUP_DESC and SUBHEADING_DESC are structurally absent for all T4 items
# in the IMAP file (the group has no sub-divisions). Confirm this is expected
# rather than a join artefact by checking the raw IMAP.
t4_imap_subgroup_na <- imap_data %>%
  filter(ITEM %in% (mbs_base %>% filter(Group == "T4") %>% pull(ItemNum))) %>%
  summarise(
    n_subgroup_na    = sum(is.na(SUBGROUP_DESC)),
    n_subheading_na  = sum(is.na(SUBHEADING_DESC)),
    n_total          = n()
  )

message(
  "INFO: In the raw IMAP, ",
  t4_imap_subgroup_na$n_subgroup_na, "/", t4_imap_subgroup_na$n_total,
  " T4 items have NA SUBGROUP_DESC and ",
  t4_imap_subgroup_na$n_subheading_na, "/", t4_imap_subgroup_na$n_total,
  " have NA SUBHEADING_DESC — these NAs are structural, not a join problem."
)

# Items where neither Benefit75 nor Benefit85 is available.
no_benefit <- obstetrics_tool_data %>%
  filter(is.na(Benefit75) & is.na(Benefit85)) %>%
  pull(ItemNum)
if (length(no_benefit) > 0) {
  message("NOTE: ", length(no_benefit), " item(s) have no benefit rate in the XML ",
          "(may be procedure-only items): ", paste(no_benefit, collapse = ", "))
}

# -- 4d. Validation summary ---------------------------------------------------
message(
  "\n✔  Validation passed\n",
  "   XML T4 items   : ", n_xml_t4, "\n",
  "   IMAP T4 matches: ", n_imap_t4, "\n",
  "   Output rows    : ", nrow(obstetrics_tool_data), "\n",
  "   Columns        : ", ncol(obstetrics_tool_data), "\n",
  "   Journey stages : ", paste(sort(unique(obstetrics_tool_data$journey_stage)), collapse = ", ")
)

# ─────────────────────────────────────────────────────────────────────────────
# 5. PREVIEW — key items across each journey stage
# ─────────────────────────────────────────────────────────────────────────────
obstetrics_tool_data %>%
  select(
    ItemNum, ScheduleFee, Benefit75, Benefit85, EMSN_Fixed_Cap,
    journey_stage, frequency_per_pregnancy,
    provider_type, is_caesarean, is_multiples
  ) %>%
  arrange(journey_stage, as.integer(ItemNum)) %>%
  as_tibble() %>%
  print(n = Inf)

# ─────────────────────────────────────────────────────────────────────────────
# 5. SAVE
# ─────────────────────────────────────────────────────────────────────────────
write_csv(obstetrics_tool_data, here::here("Output", "obstetrics_logic_table_v3.csv"))
message("Done — ", nrow(obstetrics_tool_data), " T4 items written to Output/obstetrics_logic_table_v3.csv")
