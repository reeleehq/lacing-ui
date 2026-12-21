"""Regenerate tests/fixtures/pydantic-float-strings.json: the strings pydantic reads as a float.

Run with a Python that has pydantic: python scripts/gen-pydantic-float-fixture.py tests/fixtures/pydantic-float-strings.json
"""

import itertools, json, sys
from pydantic import TypeAdapter
ta = TypeAdapter(float)
alphabet = ["1", "_", ".", "e", "+", " ", "i", "n", "f"]
acc = []
for n in range(1, 5):
    for chars in itertools.product(alphabet, repeat=n):
        s = "".join(chars)
        try:
            ta.validate_python(s); acc.append(s)
        except Exception:
            pass
for s in ["1_000", "1e1_0", "inf", "-Infinity", " nan ", " 1e5 ", "1__0", " 1_0 ", "1_0 ", "12_34.5_6e+7_8", "1_._5", "+_.1"]:
    try:
        ta.validate_python(s); acc.append(s)
    except Exception:
        pass
json.dump({"alphabet": alphabet, "max_len": 4, "extra": ["1_000", "1e1_0", "inf", "-Infinity", " nan ", " 1e5 ", "1__0", " 1_0 ", "1_0 ", "12_34.5_6e+7_8", "1_._5", "+_.1"], "accepted": sorted(set(acc))}, open(sys.argv[1], "w"), indent=0)
print(len(set(acc)))
