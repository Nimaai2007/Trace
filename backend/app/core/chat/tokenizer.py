import re
import unicodedata


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).lower()
    text = re.sub(r"\s+", " ", text).strip()
    text = re.sub(r"([.!?]+)$", "", text)
    text = re.sub(r"\b(h)+i+\b", "hi", text)
    text = re.sub(r"(.)\1{2,}", r"\1", text)
    return text


def tokenize(text: str) -> list[str]:
    text = unicodedata.normalize("NFKC", text).lower()
    text = re.sub(r"\s+", " ", text).strip()
    text = re.sub(r"([.!?]+)$", "", text)

    stretched: list[str] = []
    for word in re.findall(r"[^\s]+", text):
        shortened = re.sub(r"(.)\1{2,}", r"\1", word)
        stretched.append(shortened)

    tokens: list[str] = []
    for word in stretched:
        tokens.extend(re.findall(r"[a-z0-9]+(?:[.%'-][a-z0-9]+)*(?:[./][a-z0-9]+)*|[+*×/%=<>!-]", word))
    return tokens
