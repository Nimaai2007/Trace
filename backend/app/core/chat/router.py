import json
import math
import re
from collections import Counter, defaultdict
from pathlib import Path

from app.core.chat.tokenizer import normalize, tokenize

INTENTS = [
    "greeting", "thanks", "farewell", "acknowledgement", "identity", "capabilities",
    "help", "off_topic_math", "off_topic_code", "off_topic_general",
    "trace_query", "follow_up", "unsure",
]

DOMAIN_LEXICON = set("""
obligation obligations deadline deadlines breach clause clauses provision provisions
retention retention-policy sla dpa incident notification notify report finding findings
party parties contract agreement addendum policy regulation risk conflict conflicts
availability uptime section article service service-level customer vendor processor
controller subject data logs audit notice penalty
""".split())


class NaiveBayes:
    def __init__(self):
        self.counts: dict[str, Counter] = defaultdict(Counter)
        self.docs: Counter = Counter()
        self.vocab: set[str] = set()

    def train(self, examples: dict[str, list[str]]):
        for label, rows in examples.items():
            self.docs[label] += len(rows)
            for text in rows:
                tokens = tokenize(text)
                self.counts[label].update(tokens)
                self.vocab.update(tokens)

    def predict(self, text: str) -> tuple[str, float]:
        tokens = tokenize(text)
        if not tokens or not self.docs:
            return "unsure", 0.0
        total_docs = sum(self.docs.values())
        scores = {}
        for label in self.docs:
            denominator = sum(self.counts[label].values()) + len(self.vocab)
            score = math.log((self.docs[label] + 1) / (total_docs + len(self.docs)))
            for token in set(tokens):
                score += tokens.count(token) * math.log((self.counts[label][token] + 1) / denominator)
            scores[label] = score
        ranked = sorted(scores.items(), key=lambda item: item[1], reverse=True)
        best_label, best = ranked[0]
        second = ranked[1][1] if len(ranked) > 1 else best - 1
        confidence = 1 / (1 + math.exp(-(best - second) * 2))
        return best_label, confidence


def load_classifier() -> NaiveBayes:
    path = Path(__file__).resolve().parent / "intents.json"
    examples = {}
    if path.exists():
        examples = json.loads(path.read_text(encoding="utf-8"))
    if not examples:
        examples = {
            "trace_query": ["what is the deadline", "show the clause", "which party has the obligation"],
            "off_topic_general": ["who won yesterday", "tell me a joke", "what happened in the news"],
            "off_topic_math": ["what is 245 times 18", "calculate 10 plus 20", "solve 3x plus 2"],
            "off_topic_code": ["write a python script", "debug this javascript", "generate code"],
            "unsure": ["tell me something", "help with this", "what does this mean"],
        }
    classifier = NaiveBayes()
    classifier.train(examples)
    return classifier


_classifier = load_classifier()


def route(message: str, vocabulary: set[str] | None = None, chat_history: list | None = None) -> dict:
    norm = normalize(message)
    if re.fullmatch(r"(?:hi|hello|hey)\s+(?:there|friend)[.!]*", norm):
        return {"intent": "greeting", "confidence": 1.0, "reason": "friendly greeting"}
    remainder = re.sub(r"^(?:h(?:i)+|hello|hey|good\s+(morning|afternoon|evening)|please|thanks)\b[\s,!]*", "", norm, flags=re.I).strip()
    if not remainder:
        return {"intent": "greeting", "confidence": 1.0, "reason": "whole message is a greeting or politeness"}

    if re.search(r"\b(who\s+are\s+you|what\s+is\s+your\s+name|your\s+name)\b", remainder):
        return {"intent": "identity", "confidence": 1.0, "reason": "identity phrase"}
    if re.search(r"\b(thank(s| you)|appreciate it)\b", remainder):
        return {"intent": "thanks", "confidence": 1.0, "reason": "thanks phrase"}
    if re.search(r"\b(goodbye|bye|see you|take care)\b", remainder):
        return {"intent": "farewell", "confidence": 1.0, "reason": "farewell phrase"}
    if re.fullmatch(r"(ok|okay|got it|understood|yes|sure|noted)", remainder):
        return {"intent": "acknowledgement", "confidence": 1.0, "reason": "short acknowledgement"}
    if re.search(r"\b(what can you do|what do you do|your capabilities|help me)\b", remainder):
        return {"intent": "capabilities", "confidence": 0.95, "reason": "capabilities phrase"}
    if re.fullmatch(r"(help|how can you help|what can you help with)", remainder):
        return {"intent": "help", "confidence": 0.95, "reason": "help phrase"}

    code_request = re.search(r"\b(write|generate|create|build|debug|fix|implement|code)\b.*\b(code|script|function|program|python|javascript|java|css|html|sql|bug)\b", remainder)
    if code_request:
        return {"intent": "off_topic_code", "confidence": 0.99, "reason": "code-generation or debugging request"}

    history = chat_history or []
    had_trace_answer = any(getattr(item, "role", None) == "assistant" and getattr(item, "intent", None) in {"trace_query", "follow_up", "unsure"} for item in history)
    if had_trace_answer and re.search(r"\b(that|it|this|the (first|second|third|fourth|fifth|last) one|tell me more|more detail|why)\b", remainder):
        return {"intent": "follow_up", "confidence": 0.95, "reason": "depends on earlier TRACE answer"}

    terms = set(tokenize(remainder))
    domain = terms & (DOMAIN_LEXICON | set(vocabulary or set()))
    if domain:
        return {"intent": "trace_query", "confidence": 0.98, "reason": f"domain signal: {sorted(domain)[0]}"}

    math_only = re.search(r"^\s*(?:what\s+is\s+)?[\d\s().,+*/×÷%=-]+(?:\?)?\s*$", remainder)
    if math_only:
        return {"intent": "off_topic_math", "confidence": 0.99, "reason": "message is essentially arithmetic"}

    label, confidence = _classifier.predict(remainder)
    if confidence < 0.62:
        label = "unsure"
        return {"intent": label, "confidence": confidence, "reason": "low classifier confidence"}
    return {"intent": label, "confidence": confidence, "reason": "Naive Bayes classifier"}
