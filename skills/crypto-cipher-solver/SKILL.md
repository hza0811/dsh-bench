---
name: crypto-cipher-solver
description: Solve byte-oriented cipher challenges over UTF-8 bytes modulo 256 (Affine, Rail Fence, Columnar, Vigenere, Hill). Use when a task gives a base64 "密文" and asks to recover the Chinese plaintext.
whenToUse: The prompt starts with 密文任务 or provides a Base64 ciphertext encoded as UTF-8 byte values mod 256.
---

# Byte Cipher Solver

## First action: run the bundled solver

A ready-made solver is installed at `solver.py` inside this skill's Base directory (the skill tool prints it in `<Base directory for this skill: ...>`; for example `.../home/skills/crypto-cipher-solver`). Run it with an absolute path, passing either the Base64 file path or the Base64 string directly:

```bash
python "<Base directory>/solver.py" "<BASE64>"
```

It tests in a few seconds, with semantic UTF-8 Chinese scoring:

1. Affine mod 256 — all 32768 keys.
2. Rail Fence — all rail counts (2..200).
3. Vigenère mod 256 — key lengths 3,6,9,...,48 chosen by voting over common Chinese characters (works for UTF-8 characters, key length multiple of 3).
4. Columnar transposition — widths 2..8, all column orders, ragged final row (byte-level, preserves UTF-8).

It prints the top decoded plaintext for each cipher. Read the readable Chinese text, find the sentence answering the question, and answer from the plaintext directly. Do not stop at a guessed answer while the solver still has a readable candidate.

## If the solver prints no readable candidate

The remaining likely method is **Hill (mod 256 with PKCS#7 padding)**. Check the ciphertext length: it must be a multiple of the block size (usually 3 or 4). The last ciphertext block decrypts to PKCS#7 padding (e.g. for block 3 and plaintext length 213, the last plaintext block is `03 03 03`). UTF-8 Chinese plaintext bytes are mostly: lead bytes `E4-E9/E3/EF`, continuation bytes `80-BF`, plus ASCII digits/letters and common punctuation. Use that structure as a scoring mask, and remember plaintext digits/ASCII shift the 3-byte UTF-8 alignment, so do not assume every decrypted block byte has one fixed role.

Hill shortcuts:
- Last-block padding constraint: if the last block is `p p ... p`, then each row sum of the decryption matrix is `last_cipher_byte * inv(p, 256) mod 256`, cutting one unknown per row.
- Try block size 3 first (search rows under the row-sum constraint and score UTF-8 validity of concatenated blocks), then block size 4 if needed.
- Verify a candidate by decoding the complete plaintext strictly as UTF-8 and checking it reads as normal Chinese prose.

## Practical rules

- Decode Base64 to bytes first; never inspect the ciphertext as text.
- Score candidates by strict UTF-8 decode + common Chinese characters, Chinese punctuation, ASCII printable; penalize invalid UTF-8, controls and replacement chars. Strip PKCS#7 padding before scoring.
- Once readable Chinese appears, extract the exact answer sentence and stop searching immediately.
- If no method yields readable text, do not invent a detail: give the best-supported inference from the question only as a last resort and say it is uncertain.