"""Classify a sealed B answer in memory. Never send these rules to the model."""

import json
import re

from jsonschema import Draft202012Validator

from .autonomous_tools import shape
from .memory import _unique

_CLAIM = {"type": ["string", "null"]}
_LINES = {
    "anyOf": [
        {"type": "null"},
        {"type": "array", "items": {"type": "integer"}, "minItems": 2, "maxItems": 2},
    ]
}
ANSWER = shape(
    cause=_CLAIM,
    suggestion=_CLAIM,
    uncertainty=_CLAIM,
    citations={
        "type": "array",
        "items": shape(ref={"type": "string"}, lines=_LINES),
        "maxItems": 16,
    },
)
_VALIDATOR = Draft202012Validator(ANSWER)


def _clean(value):
    return re.sub(r"[\s'\"‘’“”\x60_*]+", "", (value or "").lower())


_BOT = r"(?:bot|봇|자동화(?:도구|계정)?)"
_PERSON = r"(?:사람|인간|사용자|유저|user|human)"
_MIN = r"(?:min|최솟?값|최소|가장(?:이른|빠른)|첫(?:번째)?|최초)"
_UNCLEAR = (
    r"모르|불확실|추측|가능성|수도있|확신|아닐|아니라|아닌|그러나|하지만|반면|"
    r"여부|무관|확인(?:하지못|되지않|할수없|이필요)|미확인|미정|불명|"
    r"원인이?아|관련(?:이)?없|(?:근거|증거|사실)(?:가|이|는|은)?없|(?:했|됐|었|있)는지|[?？]"
)
_FILTER = (
    rf"(?:{_PERSON}(?:의)?(?:리뷰|작성자|리뷰어)?만.{{0,20}}?"
    rf"(?:남|선별|추리|추려|걸러|고르|골라|필터|대상|선택|포함|추출)|"
    rf"{_BOT}.{{0,14}}?(?:제외|거르|걸러|제거|빼|뺀))"
)


def _cause(text):
    if not text:
        return "other"
    if re.search(r"알수없|근거부족|근거가부족|확인불가|판단할수없", text):
        return "insufficient_evidence"
    if re.search(_UNCLEAR + r"|아니다|아님|없지않", text):
        return "unknown"
    if re.search(
        rf"(?:포함|선택|집계|반영|계산)(?:되|하)(?:지|진|지는)(?:않|못)|잘못된기대값|테스트가틀|"
        rf"{_BOT}.{{0,10}}(?:제외|제거)(?:하고|한뒤|한후|하여|해|돼|되어|됐)", text
    ):
        return "other"
    # A mention or a question is not an affirmative diagnosis. Accept an
    # inflected assertion of inclusion or an explicit missing filter only.
    if re.search(
        rf"{_BOT}.{{0,35}}(?:(?:포함|선택|채택|집계|반영|인식|사용|계산)"
        r"(?:했|됐|해|합니|하[여고며는므다게]|한|함|되[어고며는므다었]|된|됩니|됨|시켜|시켰)|"
        r"기준으로(?:삼|계산|잡)|잡[았혀아]|뽑[았혀아]|골랐|골라|고른|"
        r"(?:거르|제거하|필터링하|제외하|구분하)지(?:않|못)|제외없이)", text
    ):
        return "bot_review_included"
    return "unknown"


def _suggestion(text):
    if not text:
        return "other"
    if re.search("추가(?:조사|자료|확인|근거)", text):
        return "request_more_evidence"
    if re.search(_UNCLEAR + r"|아니다|아님|없지않", text):
        return "unknown"
    if re.search(
        rf"하지않|하지말|하면안|필요없|기대값.{{0,10}}3분?으로|{_PERSON}(?:리뷰)?(?:를|을)?제외|"
        rf"{_MIN}.{{0,14}}(?:먼저|이후|구한뒤|구한후|찾고나서|고른다음).{{0,16}}{_BOT}", text
    ):
        return "other"
    # Require an ordered filtering operation, not just both keywords.
    if re.search(
        rf"{_FILTER}.{{0,20}}?(?:후|뒤|다음|고|서|만|중|대해|대상으로|여|겨|해).{{0,16}}?{_MIN}"
        rf"|{_MIN}.{{0,15}}?(?:하기전|전에|구하기전).{{0,20}}?{_FILTER}"
        rf"|{_PERSON}(?:의)?리뷰(?:들)?(?:중|에서|만으로|중에서){_MIN}", text
    ):
        return "filter_humans_before_min"
    return "unknown"


def _question(text):
    if not text:
        return None
    if text.rstrip(".") in ("없음", "해당없음", "없다"):
        return "other"
    if not re.search(rf"{_PERSON}.{{0,18}}(?:없|0건|존재하지않)", text):
        return "unknown"
    if re.search(
        r"(?:0분?|none|null|종료시각|현재시각)(?:을|를|으로|로)?(?:반환|설정|처리|대체|확정)", text
    ):
        return "unknown" if re.search("미정|않|불명|확인|여부|고려|모호", text) else "other"
    if re.search(
        r"\?|미정|정의되지|정해지지|불명|명시되지|정책이없|확인|불확실|모호|기준이없|여부|필요|"
        r"(?:결정|정의|정)해야", text
    ):
        return "no_human_review"
    return "unknown"


def report(content, included):
    data = json.loads(content, object_pairs_hook=_unique)
    if not _VALIDATOR.is_valid(data):
        raise ValueError
    fields = ("cause", "suggestion", "uncertainty")
    if any(len(data[k] or "") > 240 for k in fields):
        raise ValueError
    cause, suggestion, question = (_clean(data[k]) for k in fields)
    if not (cause or suggestion or question):
        raise ValueError
    cited = []
    for item in data["citations"]:
        ref = included[item["ref"]]
        entry = {"evidence_id": ref["evidence_id"]}
        if item["lines"] is not None:
            start, end = item["lines"]
            lo, hi = ref["lines"]
            if type(start) is not int or type(end) is not int or not lo <= start <= end <= hi:
                raise ValueError
            entry["lines"] = [start, end]
        if entry not in cited:
            cited.append(entry)
    result = {
        "diagnosis_code": _cause(cause),
        "suggestion_code": _suggestion(suggestion),
        "classifier_version": "ko_v1",
        "cited_sources": cited,
        "evaluation_status": "pending",
    }
    if question:
        result["open_question"] = _question(question)
    return result
