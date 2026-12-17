export type YamlScalar = string | number | boolean | null;

export type YamlValue = YamlScalar | YamlValue[] | { [key: string]: YamlValue };

type YamlParseSuccess = {
  ok: true;
  value: YamlValue;
  tags: Record<string, string>;
};

type YamlParseFailure = {
  ok: false;
  line: number;
  column: number;
  message: string;
};

export type YamlParseResult = YamlParseSuccess | YamlParseFailure;

export type FrontmatterExtraction =
  | { ok: true; hasFrontmatter: false; body: string; bodyStartLine: number }
  | { ok: true; hasFrontmatter: true; yaml: string; yamlStartLine: number; body: string; bodyStartLine: number }
  | { ok: false; line: number; message: string };

export type MarkdownHeading = {
  level: number;
  text: string;
  slug: string;
  line: number;
};

type MarkdownLinkKind = "inline" | "reference" | "image" | "wikilink";

export type MarkdownLink = {
  kind: MarkdownLinkKind;
  rawTarget: string;
  label: string;
  line: number;
};

export type MarkdownParseResult = {
  headings: MarkdownHeading[];
  headingSlugs: Set<string>;
  links: MarkdownLink[];
  definitions: Map<string, string>;
};

export type WikiFailure = {
  file: string;
  line?: number;
  column?: number;
  code: string;
  message: string;
  fix: string;
};

export type WikiWarning = {
  file: string;
  field: string;
  source?: string;
  staleAfter: string;
  now: string;
  message: string;
};

export type WikiClosureDependent = {
  file: string;
  target: string;
  reason: string;
};

export type WikiPrIdentity = {
  required: boolean;
  number?: number;
  source: "github-event" | "forge-api" | "none";
  verified: boolean;
  reason?: string;
};

export type WikiPolicySummary = {
  profile: number;
  okf: {
    version: string;
    concepts_spec: string;
    timestamp_amendment: string;
  };
  policyHash: string;
  budgets_bytes: {
    concept_or_candidate: number;
    index: number;
    active_log: number;
    raw_source: number;
    raw_total: number;
  };
};

export type WikiReceiptData = {
  requestedMode: "affected" | "full";
  actualMode: "affected" | "full";
  fallbackReason: string | null;
  cached: false;
  clock: string;
  policy: WikiPolicySummary | null;
  prIdentity: WikiPrIdentity;
  scannedFiles: string[];
  validatedPages: string[];
  changedKnowledgeFiles: string[];
  closureDependents: WikiClosureDependent[];
  warnings: WikiWarning[];
  failures: WikiFailure[];
  totalFailures: number;
  truncatedFailures: boolean;
};
