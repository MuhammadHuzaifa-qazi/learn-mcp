/**
 * Splits a policy document into ONE PASSAGE PER RULE, remembering the physical line number of
 * each rule so every answer can cite "document X, line N".
 *
 * Accepted rule lines: `1. text`, `2) text`, `- text`, or plain sentences. Blank lines and
 * Markdown headings (`# ...`) are skipped but still count toward line numbers.
 */

export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_RULES_PER_DOCUMENT = 100;
export const MAX_RULE_CHARS = 1_000;

export class PolicyDocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyDocumentError";
  }
}

export interface PolicyRule {
  /** 1-based physical line number inside the document (the citation). */
  line: number;
  content: string;
}

export function splitPolicyDocument(text: string): PolicyRule[] {
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new PolicyDocumentError(
      `Document is too large (${text.length} characters; the limit is ${MAX_DOCUMENT_CHARS}). Split it into several documents.`,
    );
  }

  const rules: PolicyRule[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      return;
    }
    const content = trimmed.replace(/^(?:\d{1,3}[.)]|[-*•])\s+/, "").trim();
    if (content === "") {
      return;
    }
    if (content.length > MAX_RULE_CHARS) {
      throw new PolicyDocumentError(
        `Line ${index + 1} is ${content.length} characters; a single rule may be at most ${MAX_RULE_CHARS}. Break it into shorter rules.`,
      );
    }
    rules.push({ line: index + 1, content });
  });

  if (rules.length === 0) {
    throw new PolicyDocumentError("The document contains no rules to index.");
  }
  if (rules.length > MAX_RULES_PER_DOCUMENT) {
    throw new PolicyDocumentError(
      `Document has ${rules.length} rules; the limit is ${MAX_RULES_PER_DOCUMENT} per document. Split it into several documents.`,
    );
  }
  return rules;
}
