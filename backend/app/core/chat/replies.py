BASIC_VARIANTS = {
    "greeting": ["Hello. What would you like to check?", "Hi. How can I help with your documents?", "Hello — ask me about a provision, deadline or finding.", "Hi. Which document or obligation should we examine?", "Greetings. What would you like TRACE Copilot to investigate?", "Hello. Share a TRACE or contract question."],
    "thanks": ["You're welcome.", "Glad I could help.", "You're welcome — tell me if you want to verify another detail.", "Happy to help.", "Any time.", "You're welcome. I can check another source if needed."],
    "farewell": ["Goodbye.", "Take care.", "Best wishes.", "Goodbye — your chat will stay available.", "Until next time.", "Done. Goodbye."],
    "acknowledgement": ["Got it.", "Understood.", "Okay.", "Noted.", "That is clear.", "Thanks for confirming."],
    "identity": ["I'm TRACE Copilot, a document-grounded compliance assistant.", "I'm TRACE Copilot, used to analyze the documents and findings in this workspace.", "My name is TRACE Copilot.", "I'm TRACE Copilot for document retrieval and compliance questions.", "TRACE Copilot is my name.", "I'm TRACE Copilot, and I ground answers in uploaded evidence."],
    "capabilities": ["I can find provisions, deadlines, findings and graph relationships in your indexed documents. I can also compare related source text.", "I can search uploaded agreements and policies, summarize source passages and surface findings.", "Ask me about obligations, clauses, deadlines, conflicts or document-specific evidence.", "I can trace a question across documents and cite the supporting passages.", "I support document search, provision lookup and workspace findings.", "I can answer TRACE and document questions, with citations to source records."],
    "help": ["Ask a specific question, or select a document and include a clause or deadline.", "Try asking about an obligation, deadline, incident notice or document title.", "I can help with a provision, finding or relationship; include the document name if possible.", "Ask what a document requires, when a deadline applies or whether a finding is supported.", "Give me a contract term or section reference and a question.", "Use a clear TRACE question such as “What is the incident notification deadline?”"],
}
OFF_TOPIC_VARIANTS = {
    "off_topic_math": ["I can help with TRACE documents, but this calculator result needs another tool.", "That's outside TRACE's document scope. I don't have a calculator here.", "I can look into contract numbers, but not general calculations.", "That is a general math question outside the TRACE Copilot scope.", "I don't calculate general math; ask me about percentages or deadlines in your documents.", "For general arithmetic, use a calculator. For document metrics, share the source."],
    "off_topic_code": ["I can explain code-related text from documents, but I don't generate or debug general code here.", "That request is outside TRACE Copilot. I work with uploaded documents and workspace evidence.", "I can't write or fix general code; ask about code requirements in your documents.", "This is outside the document-analysis scope of TRACE Copilot.", "I don't generate code. I can summarize code or security provisions from your documents.", "Ask a TRACE document question instead; general coding is outside my scope."],
    "off_topic_general": ["That's outside the documents currently in TRACE.", "I don't have reliable evidence for that outside the TRACE workspace.", "That question is outside the uploaded document scope.", "I can only answer with workspace evidence. I don't have that information here.", "Please ask about an uploaded document, obligation, deadline or finding.", "That topic isn't in TRACE's current document corpus."],
}


def reply(intent: str, chat_history: list, variant_history: dict[str, str] | None = None) -> tuple[str, str]:
    variants = BASIC_VARIANTS.get(intent) or OFF_TOPIC_VARIANTS.get(intent)
    if not variants:
        return "", ""
    history = variant_history or {}
    previous = history.get(intent)
    choices = [item for item in variants if item != previous] or variants
    chosen = choices[0]
    variant_id = f"{intent}:{variants.index(chosen)}"
    history[intent] = chosen
    return chosen, variant_id
