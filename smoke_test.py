import json

original = "태블릿 개발 확인"

encoded = json.dumps(original, ensure_ascii=False).encode("utf-8")
decoded = json.loads(encoded.decode("utf-8"))

assert decoded == original
print("TABLET_DEV_OK")
