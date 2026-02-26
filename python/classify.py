#!/usr/bin/env python3
"""
MBS Classification Pipeline
============================
Reads the raw MBS XML and IMAP files, applies NLP rules to determine
relevance and classification, and writes app/src/data/items.ts.

Usage:
    python3 python/classify.py

Run from the project root (where Data/ and app/ directories live).
"""

import csv
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

# ─────────────────────────────────────────────────────────────────────────────
# PATHS
# ─────────────────────────────────────────────────────────────────────────────
ROOT       = Path(__file__).parent.parent
XML_PATH   = ROOT / "Data" / "MBS-XML-20260301-version 2.XML"
IMAP_PATH  = ROOT / "Data" / "20260301_MBSONLINE_IMAP.txt"
OUTPUT_TS  = ROOT / "app" / "src" / "data" / "items.ts"


# ─────────────────────────────────────────────────────────────────────────────
# STEP 1: PARSE MBS XML → dict keyed by ItemNum
# ─────────────────────────────────────────────────────────────────────────────
def parse_xml(path: Path) -> dict[str, dict]:
    tree = ET.parse(path)
    root = tree.getroot()
    items = {}
    for node in root.findall(".//Data"):
        num = (node.findtext("ItemNum") or "").strip()
        if not num:
            continue
        def txt(tag):
            v = node.findtext(tag)
            return v.strip() if v else None
        def num_or_none(tag):
            v = txt(tag)
            try:
                return float(v) if v else None
            except ValueError:
                return None

        items[num] = {
            "itemNum":      num,
            "scheduleFee":  num_or_none("ScheduleFee"),
            "benefit75":    num_or_none("Benefit75"),
            "benefit85":    num_or_none("Benefit85"),
            "emnFixedCap":  num_or_none("EMSNFixedCapAmount"),
            "description":  txt("Description") or "",
            "group":        txt("Group") or "",
            "subGroup":     txt("SubGroup"),
            "benefitType":  txt("BenefitType"),
            "feeType":      txt("FeeType"),
        }
    return items


# ─────────────────────────────────────────────────────────────────────────────
# STEP 2: PARSE IMAP → dict keyed by ITEM (active rows only)
# ─────────────────────────────────────────────────────────────────────────────
def parse_imap(path: Path) -> dict[str, dict]:
    imap = {}
    with open(path, encoding="latin-1") as f:
        reader = csv.DictReader(f, delimiter="\t")
        for row in reader:
            # Only keep active items (end date = 31/12/9999)
            if row.get("Item_End_Date", "").strip() != "31/12/9999":
                continue
            item = row["ITEM"].strip()
            if not item:
                continue
            # If multiple rows per item (shouldn't happen for active items),
            # last one wins — but we guard against duplicates in validation.
            imap[item] = {
                "categoryDesc": row.get("CATEGORY_DESC", "").strip(),
                "groupDesc":    row.get("GROUP_DESC", "").strip(),
                "subgroupDesc": row.get("SUBGROUP_DESC", "").strip(),
            }
    return imap


# ─────────────────────────────────────────────────────────────────────────────
# STEP 3: RELEVANCE FILTER
# ─────────────────────────────────────────────────────────────────────────────
def is_relevant(item: dict) -> bool:
    """Return True if this item belongs to a group/subgroup we include."""
    # Exclude derived-fee items (FeeType='D') — these are bulk-billing incentive
    # items with no fixed schedule fee, not directly billable procedures.
    if item.get("feeType") == "D":
        return False

    group    = item["group"]
    subgroup = item["subGroup"] or ""

    # Tier 1 — full-group inclusion
    if group in ("T4", "M13", "M19"):
        return True

    # Tier 2 — subgroup inclusion
    if group == "I1" and subgroup == "5":
        # Pregnancy-related / obstetric ultrasound — include all 31 items
        return True
    if group == "I1" and subgroup == "1":
        # General ultrasound — include only pelvic, abdominal, and urinary
        # items relevant to OB/GYN (exclude head, neck, orbital, scrotum, breast)
        desc_lower = item["description"].lower()
        return any(kw in desc_lower for kw in [
            "pelvis", "abdomen", "uterus", "ovari", "transvaginal", "urinary"
        ])
    if group == "T8" and subgroup == "4":
        return True

    return False


# ─────────────────────────────────────────────────────────────────────────────
# STEP 4: NLP CLASSIFICATION RULES
# ─────────────────────────────────────────────────────────────────────────────

def _match(pattern: str, text: str) -> bool:
    return bool(re.search(pattern, text, re.IGNORECASE))


# ── Journey Stage ─────────────────────────────────────────────────────────────

def classify_journey_stage(item: dict) -> str:
    desc  = item["description"]
    group = item["group"]
    sg    = item["subGroup"] or ""

    # ── T4 (Obstetrics) ────────────────────────────────────────────────────
    if group == "T4":
        # initial_booking: "initial attendance" but NOT "after the initial attendance"
        if _match(r"initial attendance", desc) and not _match(r"after the initial attendance", desc):
            return "initial_booking"
        if _match(r"planning and management", desc):
            return "planning_management"
        if _match(r"pregnancy loss", desc):
            return "pregnancy_loss"
        # Fetal diagnostic / therapeutic procedures
        if _match(
            r"amniocentesis|chorionic villus|fetal blood|feto.amniotic|"
            r"fetal intravascular|fetal intraperitoneal|amnioinfusion|fetal fluid",
            desc,
        ):
            return "antenatal_intervention"
        # Postnatal — checked BEFORE delivery to prevent false positives
        if _match(
            r"postnatal.*attendance|postnatal professional|"
            r"postpartum haemorrhage|post-partum haemorrhage",
            desc,
        ):
            return "postnatal"
        # Delivery — exclude conservative antenatal admissions
        if _match(
            r"labour|caesarean|cesarean|induction|vaginal birth|laceration|"
            r"inversion of the uterus|third degree tear|"
            r"evacuation.*retained|retained.*conception",
            desc,
        ) and not _match(
            r"threatened premature labour treated by bed rest|"
            r"threatened premature labour treated by oral",
            desc,
        ):
            return "delivery"
        # General antenatal
        if _match(
            r"antenatal|antepartum|cervix|pre-eclampsia|eclampsia|"
            r"after the initial attendance",
            desc,
        ):
            return "antenatal"
        return "other"  # triggers validation error

    # ── I1 / SG5 (Obstetric ultrasound) ───────────────────────────────────
    if group == "I1" and sg == "5":
        if _match(
            r"nuchal translucency|first trimester|NT scan|dating scan|"
            r"NT measurement",
            desc,
        ):
            return "planning_management"
        return "antenatal"

    # ── I1 / SG1 (Pelvic / abdominal ultrasound — gynaecological) ─────────
    if group == "I1" and sg == "1":
        if _match(r"ectopic|ovarian|uterus|uterine|gynaecological", desc):
            return "antenatal"
        return "gynaecological"

    # ── T8 / SG4 (Gynaecological surgical) ────────────────────────────────
    if group == "T8" and sg == "4":
        if _match(
            r"curettage|evacuation.*uterus|gravid uterus|"
            r"incomplete miscarriage|ectopic",
            desc,
        ):
            return "pregnancy_loss"
        if _match(r"caesarean|cesarean|intrapartum", desc):
            return "delivery"
        return "gynaecological"

    # ── M13 / M19 (Participating midwife) ─────────────────────────────────
    if group in ("M13", "M19"):
        if _match(r"postnatal|post-natal", desc):
            return "postnatal"
        if _match(r"\blabour\b|\bbirth\b", desc):
            return "delivery"
        # Default: antenatal (covers "antenatal" keyword and general attendance)
        return "antenatal"

    return "other"


# ── Provider Type ─────────────────────────────────────────────────────────────

def classify_provider_type(item: dict) -> list[str]:
    desc  = item["description"]
    group = item["group"]

    # M13/M19: always midwife
    if group in ("M13", "M19"):
        return ["midwife"]

    is_specialist   = _match(r"specialist in the practice", desc)
    # Match "obstetrician or general practitioner" as a phrase, OR obstetrician
    # and general practitioner listed separately as alternatives (e.g. 16408)
    is_obs_gp       = (
        _match(r"obstetrician or general practitioner", desc)
        or (_match(r"obstetrician", desc) and _match(r"general practitioner", desc))
    )
    # "midwife" as claimant — but NOT when midwife is the referrer only
    is_midwife      = (
        _match(r"midwife", desc)
        and not _match(r"transferred by a participating midwife|referred by a participating midwife", desc)
    )
    is_practitioner = _match(r"by a practitioner|by the practitioner", desc)

    if is_specialist:
        return ["specialist_only"]

    # Compound: both obs/GP and midwife listed as co-equal eligible providers
    if is_obs_gp and is_midwife:
        return ["obstetrician_or_gp", "midwife"]

    if is_obs_gp:
        return ["obstetrician_or_gp"]

    if is_midwife:
        return ["midwife"]

    if is_practitioner:
        return ["any_practitioner"]

    return ["any_medical_practitioner"]


# ── Frequency Per Pregnancy ───────────────────────────────────────────────────

def extract_frequency(desc: str) -> int | None:
    # Pattern 1+2: once per pregnancy
    if re.search(
        r"once (?:only )?(?:per|for|in) (?:a |the |each )?pregnancy|"
        r"payable once (?:only )?(?:per|for) (?:a )?pregnancy",
        desc,
        re.IGNORECASE,
    ):
        return 1
    # Pattern 3: N times for a pregnancy
    m = re.search(r"(\d+) times? for a pregnancy", desc, re.IGNORECASE)
    if m:
        return int(m.group(1))
    # Pattern 4: maximum of N per pregnancy
    m = re.search(
        r"maximum of (\d+) (?:services?|times?|\w+s?) per pregnancy",
        desc,
        re.IGNORECASE,
    )
    if m:
        return int(m.group(1))
    return None


# ── Boolean Flags ─────────────────────────────────────────────────────────────

def classify_flags(item: dict) -> dict:
    desc = item["description"]
    return {
        "isCaesarean":     _match(r"caesarean|cesarean", desc),
        "isMultiples":     _match(r"multiple|twins|each additional", desc),
        "isComplex":       _match(r"complicated|complication|haemorrhage|special measures|high risk", desc),
        "isTelehealth":    _match(r"video|phone attendance|telehealth", desc),
        "requiresHospital":_match(r"admitted|admitted patient", desc),
        "is28WeeksPlus":   _match(r"28 weeks", desc),
    }


# ── isReferred (I1-specific) ──────────────────────────────────────────────────

def classify_referred(item: dict) -> bool | None:
    if item["group"] != "I1":
        return None
    desc = item["description"]
    if re.search(r"\(R\)", desc):
        return True
    if re.search(r"\(NR\)", desc):
        return False
    return None


# ── timingNote ────────────────────────────────────────────────────────────────
# Captures WHEN a code can be billed (gestational windows, billing windows
# relative to birth/event). Deliberately excludes symptom/appointment duration
# (e.g. "lasting at least 20 minutes", "2 minutes of bradycardia").

def extract_timing_note(item: dict) -> str | None:
    desc = item["description"]

    # ── Gestational week windows ──────────────────────────────────────────────

    # "N to M weeks [of] gestation"  e.g. "12 to 16 weeks of gestation"
    m = re.search(r"(\d+)\s+to\s+(\d+)\s+weeks?\s+(?:of\s+)?gestation", desc, re.IGNORECASE)
    if m:
        return f"{m.group(1)}–{m.group(2)} weeks gestation"

    # "between N and M weeks [of] gestation"  e.g. "between 14 and 30 weeks of gestation"
    m = re.search(r"between\s+(\d+)\s+and\s+(\d+)\s+weeks?\s+(?:of\s+)?gestation", desc, re.IGNORECASE)
    if m:
        return f"{m.group(1)}–{m.group(2)} weeks gestation"

    # "after/beyond/on or after N weeks [of] gestation"  e.g. "after 22 weeks of gestation"
    m = re.search(r"(?:on\s+or\s+)?(?:after|beyond)\s+(\d+)\s+weeks?\s+(?:of\s+)?gestation", desc, re.IGNORECASE)
    if m:
        return f"≥{m.group(1)} weeks gestation"

    # "after N weeks" without explicit "gestation" — only in non-postnatal context
    # (e.g. "after 36 weeks, if no contraindication" for ECV)
    if not re.search(r"after\s+(?:the\s+)?birth|postnatal", desc, re.IGNORECASE):
        m = re.search(r"(?:after|beyond)\s+(\d+)\s+weeks?", desc, re.IGNORECASE)
        if m:
            return f"≥{m.group(1)} weeks"

    # ── Billing windows relative to birth ────────────────────────────────────

    # "between N days/weeks and M days/weeks after [the] birth"
    m = re.search(
        r"between\s+(\d+)\s+(?:days?|weeks?|months?)\s+and\s+(\d+)\s+(days?|weeks?|months?)"
        r"\s+after(?:\s+the)?\s+birth",
        desc, re.IGNORECASE,
    )
    if m:
        return f"{m.group(1)}–{m.group(2)} {m.group(3)} after birth"

    # "within N days/weeks/months after/of [the] birth"
    m = re.search(
        r"within\s+(\d+)\s+(days?|weeks?|months?)\s+(?:after|of)(?:\s+the)?\s+birth",
        desc, re.IGNORECASE,
    )
    if m:
        return f"within {m.group(1)} {m.group(2)} of birth"

    return None


# ── Full classification ───────────────────────────────────────────────────────

def classify(item: dict) -> dict:
    flags = classify_flags(item)
    return {
        "itemNum":              item["itemNum"],
        "scheduleFee":          item["scheduleFee"],
        "benefit75":            item["benefit75"],
        "benefit85":            item["benefit85"],
        "emnFixedCap":          item["emnFixedCap"],
        "description":          item["description"],
        "journeyStage":         classify_journey_stage(item),
        "frequencyPerPregnancy":extract_frequency(item["description"]),
        "providerTypes":        classify_provider_type(item),
        "isCaesarean":          flags["isCaesarean"],
        "isMultiples":          flags["isMultiples"],
        "isComplex":            flags["isComplex"],
        "isTelehealth":         flags["isTelehealth"],
        "requiresHospital":     flags["requiresHospital"],
        "is28WeeksPlus":        flags["is28WeeksPlus"],
        "timingNote":           extract_timing_note(item),
        "mbsGroup":             item["group"],
        "subGroup":             item["subGroup"],
        "isReferred":           classify_referred(item),
        "isReferencedOnly":     False,
    }


# ─────────────────────────────────────────────────────────────────────────────
# STEP 5: CROSS-REFERENCE INCLUSION (second pass)
# ─────────────────────────────────────────────────────────────────────────────

def add_cross_references(classified: dict[str, dict], all_xml: dict[str, dict]) -> dict[str, dict]:
    """
    Scan all included item descriptions for 5-6 digit codes.
    If a referenced code is NOT already in the set and IS in the XML, add it
    with isReferencedOnly=True.
    Returns updated classified dict.
    """
    found_refs: set[str] = set()
    def can_add(code: str) -> bool:
        """Only add cross-refs that have a usable schedule fee."""
        xml_item = all_xml.get(code)
        if xml_item is None:
            return False
        if xml_item.get("feeType") == "D":
            return False  # derived-fee items have no fixed schedule fee
        if xml_item.get("scheduleFee") is None:
            return False
        return True

    for item in list(classified.values()):
        desc = item["description"]
        codes = re.findall(r"\b(\d{5,6})\b", desc)
        for code in codes:
            if code not in classified and can_add(code):
                found_refs.add(code)

    added = 0
    for code in sorted(found_refs):
        xml_item = all_xml[code]
        classified_item = classify(xml_item)
        classified_item["isReferencedOnly"] = True
        classified[code] = classified_item
        added += 1

    if added:
        print(f"  Cross-references added: {added} items")
        # Do a second-pass in case cross-refs reference more codes
        new_refs: set[str] = set()
        for code in found_refs:
            desc = all_xml[code]["description"]
            for c in re.findall(r"\b(\d{5,6})\b", desc):
                if c not in classified and can_add(c):
                    new_refs.add(c)
        for code in sorted(new_refs):
            xml_item = all_xml[code]
            classified_item = classify(xml_item)
            classified_item["isReferencedOnly"] = True
            classified[code] = classified_item
        if new_refs:
            print(f"  Second-pass cross-references added: {len(new_refs)} items")

    return classified


# ─────────────────────────────────────────────────────────────────────────────
# STEP 6: VALIDATION
# ─────────────────────────────────────────────────────────────────────────────

ANCHORS = [
    {"itemNum": "16590", "journeyStage": "planning_management", "scheduleFee": 434.85},
    {"itemNum": "16519", "journeyStage": "delivery",            "scheduleFee": 809.55},
    {"itemNum": "16401", "journeyStage": "initial_booking",     "scheduleFee": 99.75},
    {"itemNum": "16400", "journeyStage": "antenatal",           "scheduleFee": 31.80},
]


def validate(classified: dict[str, dict]) -> None:
    errors = []
    warnings = []

    # 1. Anchor items
    for anchor in ANCHORS:
        num = anchor["itemNum"]
        if num not in classified:
            errors.append(f"ANCHOR MISSING: item {num} not found in output")
            continue
        item = classified[num]
        if item["journeyStage"] != anchor["journeyStage"]:
            errors.append(
                f"ANCHOR STAGE WRONG: {num} expected '{anchor['journeyStage']}' "
                f"got '{item['journeyStage']}'"
            )
        fee = item["scheduleFee"]
        if fee is None or abs(fee - anchor["scheduleFee"]) > 0.10:
            warnings.append(
                f"FEE CHANGE: {num} expected ${anchor['scheduleFee']} got ${fee} "
                f"— MBS schedule may have been updated"
            )

    # 2. No duplicates (dict keyed by itemNum, so inherently unique, but check)
    if len(classified) != len(set(classified.keys())):
        errors.append("DUPLICATE ITEMS detected in output dict")

    # 3. No missing fees
    no_fee = [n for n, i in classified.items() if i["scheduleFee"] is None]
    if no_fee:
        errors.append(f"MISSING FEE: {', '.join(sorted(no_fee))}")

    # 4. No unclassified T4 items
    unclassified = [
        n for n, i in classified.items()
        if i["mbsGroup"] == "T4" and i["journeyStage"] == "other"
    ]
    if unclassified:
        errors.append(
            f"UNCLASSIFIED T4 ITEMS (journeyStage='other'): {', '.join(sorted(unclassified))}"
        )

    if errors:
        print("\n✗  VALIDATION FAILED:")
        for e in errors:
            print(f"   {e}")
        sys.exit(1)

    if warnings:
        print("\n⚠  Warnings:")
        for w in warnings:
            print(f"   {w}")

    # Summary
    by_group: dict[str, int] = {}
    by_stage: dict[str, int] = {}
    refs_only = sum(1 for i in classified.values() if i.get("isReferencedOnly"))
    for item in classified.values():
        g = item["mbsGroup"]
        s = item["journeyStage"]
        by_group[g] = by_group.get(g, 0) + 1
        by_stage[s] = by_stage.get(s, 0) + 1

    print("\n✔  Validation passed")
    print(f"   Total items : {len(classified)}")
    print(f"   Cross-refs  : {refs_only}")
    print("   By group    :", ", ".join(f"{g}={c}" for g, c in sorted(by_group.items())))
    print("   By stage    :", ", ".join(f"{s}={c}" for s, c in sorted(by_stage.items())))


# ─────────────────────────────────────────────────────────────────────────────
# STEP 7: SERIALISE TO items.ts
# ─────────────────────────────────────────────────────────────────────────────

TS_HEADER = """\
// ┌─────────────────────────────────────────────────────────────────────────┐
// │  GENERATED FILE — do not edit manually.                                 │
// │  Run: python3 python/classify.py                                        │
// └─────────────────────────────────────────────────────────────────────────┘

export type ProviderType =
  | 'specialist_only'
  | 'obstetrician_or_gp'
  | 'midwife'
  | 'any_practitioner'
  | 'any_medical_practitioner'

export interface MbsItem {
  itemNum: string;
  scheduleFee: number;
  benefit75: number | null;
  benefit85: number | null;
  emnFixedCap: number | null;
  description: string;
  journeyStage: string;
  frequencyPerPregnancy: number | null;
  providerTypes: ProviderType[];
  isCaesarean: boolean;
  isMultiples: boolean;
  isComplex: boolean;
  isTelehealth: boolean;
  requiresHospital: boolean;
  is28WeeksPlus: boolean;
  timingNote: string | null;
  mbsGroup: string;
  subGroup: string | null;
  isReferred: boolean | null;
  isReferencedOnly: boolean;
}

export const MBS_ITEMS: MbsItem[] = \
"""


def serialise_value(v) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, list):
        return "[" + ", ".join(serialise_value(i) for i in v) + "]"
    if isinstance(v, (int, float)):
        # Render ints without decimal, floats with up to 2 dp
        if isinstance(v, float) and v == int(v):
            return str(int(v))
        return repr(round(v, 2))
    # String — escape backslashes and double quotes, use JSON encoding
    return json.dumps(v)


def serialise_item(item: dict) -> str:
    field_order = [
        "itemNum", "scheduleFee", "benefit75", "benefit85", "emnFixedCap",
        "description", "journeyStage", "frequencyPerPregnancy", "providerTypes",
        "isCaesarean", "isMultiples", "isComplex", "isTelehealth",
        "requiresHospital", "is28WeeksPlus", "timingNote",
        "mbsGroup", "subGroup", "isReferred", "isReferencedOnly",
    ]
    lines = []
    for field in field_order:
        val = item.get(field)
        lines.append(f'    "{field}": {serialise_value(val)}')
    return "  {\n" + ",\n".join(lines) + "\n  }"


def write_ts(classified: dict[str, dict], path: Path) -> None:
    # Sort: primary group order, then by item number ascending
    GROUP_ORDER = {"T4": 0, "I1": 1, "T8": 2, "M13": 3, "M19": 4}
    items = list(classified.values())
    items.sort(key=lambda x: (
        GROUP_ORDER.get(x["mbsGroup"], 99),
        x.get("isReferencedOnly", False),
        x["itemNum"].zfill(10),
    ))

    body = "[\n"
    for i, item in enumerate(items):
        body += serialise_item(item)
        if i < len(items) - 1:
            body += ","
        body += "\n"
    body += "]\n"

    content = TS_HEADER + body
    path.write_text(content, encoding="utf-8")
    print(f"\n  Written → {path}")


# ─────────────────────────────────────────────────────────────────────────────
# MAIN
# ─────────────────────────────────────────────────────────────────────────────

def main():
    print("MBS Classification Pipeline")
    print("=" * 40)

    print("\nStep 1: Parsing MBS XML…")
    all_xml = parse_xml(XML_PATH)
    print(f"  {len(all_xml)} items in XML")

    print("\nStep 2: Parsing IMAP…")
    imap = parse_imap(IMAP_PATH)
    print(f"  {len(imap)} active IMAP entries")

    print("\nStep 3: Applying relevance filter…")
    relevant = {num: item for num, item in all_xml.items() if is_relevant(item)}
    print(f"  {len(relevant)} items pass relevance filter")

    print("\nStep 4: Classifying items…")
    classified: dict[str, dict] = {}
    for num, item in relevant.items():
        classified[num] = classify(item)

    print("\nStep 5: Adding cross-references…")
    classified = add_cross_references(classified, all_xml)

    print("\nStep 6: Validating…")
    validate(classified)

    print("\nStep 7: Writing items.ts…")
    write_ts(classified, OUTPUT_TS)

    print("\nDone.")


if __name__ == "__main__":
    main()
