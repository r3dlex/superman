import { posix } from "node:path";
import { isBuildInput } from "./csharpWorkingTree.ts";
import type { ProviderForceFullTrigger } from "./types.ts";

export type Element = { name: string; attributes: Map<string, string>; text: string };
export type ScanResult = { ok: true; elements: Element[] } | { ok: false; reason: string };

const TEST_WORDS = ["test", "xunit", "nunit", "tunit", "coverlet"];
const PACKAGE_ELEMENTS = ["packagereference", "globalpackagereference"];
const DECLARED_INPUT_ITEMS = ["compile", "embeddedresource", "additionalfiles", "content", "none"];
const DECLARED_INPUT_ATTRS = ["include", "update"];
const UNEVALUATED_EXPRESSIONS = ["$(", "@(", "%", "&#"];
const PARENT_PATHS = ["../", "..\\"];
const EVERY_VALUE_HAZARD = [...UNEVALUATED_EXPRESSIONS, ...PARENT_PATHS];
const CONDITION_HAZARDS = [
  ...PARENT_PATHS,
  "$(solution",
  "$(buildingsolutionfile",
  "$(currentsolutionconfigurationcontents",
  "&#",
  "$([",
];
const EXISTS_CALL = /exists\s*\(/i;
const SOLUTION_GLOBAL = "is a global property of a solution build, which dotnet build <project> does not pass";
const MOVES_EXTENSIONS =
  "moves the project extensions MSBuild imports out of obj/, where the C# provider looks for them";
const REDIRECTS_IMPORTS = "redirects implicit MSBuild imports outside the supported MSBuild profile";
const OUTSIDE_STATIC_EVAL = "runs MSBuild build logic outside static evaluation";
const ASSIGNMENT_HAZARDS = new Map([
  ["configuration", SOLUTION_GLOBAL],
  ["platform", SOLUTION_GLOBAL],
  ["baseintermediateoutputpath", MOVES_EXTENSIONS],
  ["msbuildprojectextensionspath", MOVES_EXTENSIONS],
  ["useartifactsoutput", MOVES_EXTENSIONS],
  ["artifactspath", MOVES_EXTENSIONS],
  ["filebasedappartifactspath", MOVES_EXTENSIONS],
  ["directorybuildpropspath", REDIRECTS_IMPORTS],
  ["directorybuildtargetspath", REDIRECTS_IMPORTS],
  ["directorypackagespropspath", REDIRECTS_IMPORTS],
  ["directorybuildpropsfile", REDIRECTS_IMPORTS],
  ["directorybuildtargetsfile", REDIRECTS_IMPORTS],
  ["directorypackagespropsfile", REDIRECTS_IMPORTS],
  ["importdirectorybuildprops", REDIRECTS_IMPORTS],
  ["importdirectorybuildtargets", REDIRECTS_IMPORTS],
  ["importdirectorypackagesprops", REDIRECTS_IMPORTS],
  ["importprojectextensionprops", REDIRECTS_IMPORTS],
  ["importprojectextensiontargets", REDIRECTS_IMPORTS],
  ["target", OUTSIDE_STATIC_EVAL],
  ["usingtask", OUTSIDE_STATIC_EVAL],
  ["msbuild", OUTSIDE_STATIC_EVAL],
  ["prebuildevent", OUTSIDE_STATIC_EVAL],
  ["postbuildevent", OUTSIDE_STATIC_EVAL],
]);
const CUSTOM_IMPORT_PREFIXES = ["custombefore", "customafter"];
const PROVIDER_RESOLVED_PATH_ATTRIBUTE = new Map([
  ["projectreference", "include"],
  ["import", "project"],
]);

function findTagEnd(xml: string, start: number): number {
  let quote = "";
  const token = /["'>]/g;
  token.lastIndex = start;
  for (let match = token.exec(xml); match !== null; match = token.exec(xml)) {
    const ch = match[0];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === ">") {
      return match.index;
    } else {
      quote = ch;
    }
  }
  return -1;
}

function parseTagAttributes(
  raw: string,
): { ok: true; attributes: Map<string, string> } | { ok: false; reason: string } {
  const trimmed = raw.trimEnd();
  const attributes = new Map<string, string>();
  const attr = /\s+([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
  let pos = 0;
  for (const _ of new Uint8Array(trimmed.length)) {
    if (pos >= trimmed.length) break;
    attr.lastIndex = pos;
    const match = attr.exec(trimmed);
    if (!match) return { ok: false, reason: "malformed tag attributes" };
    const key = match[1].toLowerCase();
    if (attributes.has(key)) return { ok: false, reason: `duplicate attribute ${key}` };
    const value = match[2] !== undefined ? match[2] : (match[3] as string);
    attributes.set(key, value);
    pos = attr.lastIndex;
  }
  return { ok: true, attributes };
}

function scanOpenTag(source: string, pos: number, elements: Element[], stack: Element[]): number | string {
  const end = findTagEnd(source, pos + 1);
  if (end === -1) return "unclosed opening tag";
  const inner = source.slice(pos + 1, end).trimEnd();
  const selfClosing = inner.endsWith("/");
  const body = selfClosing ? inner.slice(0, -1) : inner;
  const nameMatch = /^([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(body);
  if (!nameMatch) return "malformed tag name";
  const parsed = parseTagAttributes(body.slice(nameMatch[0].length));
  if (!parsed.ok) return parsed.reason;
  const element: Element = { name: nameMatch[1].toLowerCase(), attributes: parsed.attributes, text: "" };
  elements.push(element);
  if (!selfClosing) stack.push(element);
  return end + 1;
}

function scanCloseTag(source: string, pos: number, stack: Element[]): number | string {
  const end = source.indexOf(">", pos + 2);
  if (end === -1) return "unclosed closing tag";
  const closeName = source
    .slice(pos + 2, end)
    .trim()
    .toLowerCase();
  const opened = stack.pop();
  return opened?.name === closeName ? end + 1 : `mismatched closing tag </${closeName}>`;
}

function scanMarkup(source: string, pos: number, elements: Element[], stack: Element[]): number | string {
  if (source.startsWith("<!--", pos)) {
    const end = source.indexOf("-->", pos + 4);
    return end === -1 ? "unclosed <!-- comment" : end + 3;
  }
  if (source.startsWith("<?", pos)) {
    const end = source.indexOf("?>", pos + 2);
    if (end === -1) return "unclosed <? processing instruction";
    return /^xml\s/i.test(source.slice(pos + 2, end)) ? end + 2 : "unsupported <? processing instruction";
  }
  if (source.startsWith("<!", pos)) {
    return source.slice(pos, pos + 9).toLowerCase() === "<![cdata["
      ? "unsupported <![cdata[ section"
      : "unsupported <! markup declaration";
  }
  if (source.startsWith("</", pos)) return scanCloseTag(source, pos, stack);
  return scanOpenTag(source, pos, elements, stack);
}

export function scan(xml: string): ScanResult {
  const elements: Element[] = [];
  const stack: Element[] = [];
  let pos = 0;
  for (const _ of new Uint8Array(xml.length)) {
    const open = xml.indexOf("<", pos);
    const chunk = xml.slice(pos, open === -1 ? xml.length : open);
    const top = stack.at(-1);
    if (top) top.text += chunk;
    else if (chunk.trim() !== "") return { ok: false, reason: "unexpected text outside root element" };
    if (open === -1) break;
    const next = scanMarkup(xml, open, elements, stack);
    if (typeof next === "string") return { ok: false, reason: next };
    pos = next;
  }
  const unclosed = stack.at(-1);
  if (unclosed) return { ok: false, reason: `unclosed <${unclosed.name}> element` };
  return { ok: true, elements };
}

function hasAbsolutePath(value: string): boolean {
  return value
    .split(";")
    .map((segment) => segment.trim())
    .some((segment) => segment.startsWith("/") || segment.startsWith("\\") || /^[a-z]:/i.test(segment));
}

function valueHazards(elementName: string, attribute: string): string[] {
  if (attribute === "condition") return CONDITION_HAZARDS;
  if (PROVIDER_RESOLVED_PATH_ATTRIBUTE.get(elementName) === attribute) return UNEVALUATED_EXPRESSIONS;
  return EVERY_VALUE_HAZARD;
}

function elementAssignmentHazard(file: string, element: Element): ProviderForceFullTrigger | undefined {
  const reason = ASSIGNMENT_HAZARDS.get(element.name);
  if (reason !== undefined) return { reason: `${file}: <${element.name}> ${reason}`, file };
  if (CUSTOM_IMPORT_PREFIXES.some((prefix) => element.name.startsWith(prefix))) {
    return { reason: `${file}: <${element.name}> ${REDIRECTS_IMPORTS}`, file };
  }
  return undefined;
}

function elementValueHazard(file: string, element: Element): ProviderForceFullTrigger | undefined {
  for (const [key, value] of element.attributes) {
    const token = valueHazards(element.name, key).find((candidate) => value.toLowerCase().includes(candidate));
    if (token) return { reason: `${file}: ${token} in "${value}" is outside the supported MSBuild profile`, file };
    if (key === "condition" && EXISTS_CALL.test(value)) {
      return { reason: `${file}: exists( in "${value}" is outside the supported MSBuild profile`, file };
    }
    if (hasAbsolutePath(value)) {
      return { reason: `${file}: absolute path "${value}" is outside the supported MSBuild profile`, file };
    }
  }
  const textToken = EVERY_VALUE_HAZARD.find((candidate) => element.text.includes(candidate));
  if (textToken) {
    return { reason: `${file}: ${textToken} in "${element.text}" is outside the supported MSBuild profile`, file };
  }
  if (hasAbsolutePath(element.text)) {
    return { reason: `${file}: absolute path "${element.text}" is outside the supported MSBuild profile`, file };
  }
  return undefined;
}

function declaredInputHazard(file: string, element: Element): ProviderForceFullTrigger | undefined {
  if (!DECLARED_INPUT_ITEMS.includes(element.name)) return undefined;
  for (const attr of DECLARED_INPUT_ATTRS) {
    const value = element.attributes.get(attr);
    if (value === undefined) continue;
    const unsupported = value
      .split(";")
      .map((segment) => segment.trim().replaceAll("\\", "/"))
      .some((segment) => segment.includes("*") || segment.includes("?") || !isBuildInput(segment));
    if (unsupported) {
      return {
        reason: `${file}: <${element.name} ${attr}="${value}"> references a non-MSBuild or wildcard input outside the supported MSBuild profile`,
        file,
      };
    }
  }
  return undefined;
}

export function profileTrigger(file: string, elements: readonly Element[]): ProviderForceFullTrigger | undefined {
  for (const element of elements) {
    const found =
      elementAssignmentHazard(file, element) ?? elementValueHazard(file, element) ?? declaredInputHazard(file, element);
    if (found) return found;
  }
  return undefined;
}

export function namedPaths(elements: readonly Element[], name: string, attribute: string, dir: string): string[] {
  return elements
    .filter((element) => element.name === name)
    .map((element) => posix.join(dir, (element.attributes.get(attribute) ?? "").replaceAll("\\", "/")));
}

export function packageIds(elements: readonly Element[]): string[] {
  return elements
    .filter((element) => PACKAGE_ELEMENTS.includes(element.name))
    .map((element) => (element.attributes.get("include") ?? "").toLowerCase());
}

export function testElements(elements: readonly Element[]): string[] {
  return elements.map(({ name }) => name).filter((name) => TEST_WORDS.some((word) => name.includes(word)));
}

export function lastPropertyValue(elements: readonly Element[], name: string): string | undefined {
  return elements
    .filter((element) => element.name === name)
    .map((element) => element.text.trim().toLowerCase())
    .pop();
}
