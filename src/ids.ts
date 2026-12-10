// AI-DLC の記録（Markdown）に書かれた ID（R-05、C-03、ADR-002、FR1.1、US1.1、Q1 など）を拾う純粋なロジック。
// VS Code の API には依存しないので、node:test で直接テストできる。読むだけで、ファイルを変えない。
//
// 拾うのは ID を「決めている」書き方だけで、文中で ID に触れているだけのところは拾わない。
// 書式は AI-DLC 2.11.1 の記録に合わせている。書式が変わったらここを直す。
//   - 表: 見出しの 1 列目が「ID」などの表の行（例: `| R-01 | Risk | … |`）。raid-log、constraint-register、reviews など。
//     1 列目の見出しが Story、AC、FR、Requirement などの表は、他で決めた ID を並べた対応表なので拾わない。
//   - 見出し: `## ADR-001: …`、`### US1.1 …`、`## Q1. …`
//   - 太字: `- **FR1.1** …`、`- **AC1（FR1）**: …`、`**AC1.1.1 — …**`
//   - 箇条書きで ID の直後に `:` が来る行: `- O3: …`、`- AC-1（FR-8）: …`
//   - YAML: `- id: BR1.1` と、その下の `statement:`（rules.md）
// コードブロック（```）の中は、YAML の id だけを見る。

export type IdField = { label: string; value: string };

export type IdEntry = {
  id: string;
  // 0 始まりの行番号。
  line: number;
  // 一覧の行に出す一言。
  summary: string;
  // 表の他の列（見出しと値）。
  fields: IdField[];
  // 見出しや太字の下に続く本文（長いときは切る）。
  body?: string;
};

const ID = String.raw`[A-Z]{1,6}-?\d+(?:[.-]\d+)*`;
const ID_ONLY = new RegExp(`^${ID}$`);
// ID の直後に来てよい文字。`Q1=A`（回答のメモ）のような書き方は拾わない。
const ID_HEAD = new RegExp(String.raw`^(${ID})(?=$|[\s.:：—–、,（(])`);
const BULLET = new RegExp(String.raw`^\s*[-*+]\s+(${ID})((?:（[^）]*）|\([^)]*\))?)\s*[:：](.*)$`);
const BODY_MAX = 600;
const SUMMARY_MAX = 200;

// ID を決めている表の 1 列目の見出し（小文字にして比べる）。
// Target ID は build-and-test-summary の確かめる項目、# は性能試験の項目や既知の問題、Rule と 規則 は functional-spec の規則、
// Unit と Unit ID は unit-of-work の unit。
const ID_COLUMN = new Set(["id", "#", "no", "no.", "番号", "target id", "rule", "規則", "unit", "unit id"]);

// 表の行のうち、一言に使う列の見出し。無ければ一番長い列を使う。
const SUMMARY_COLUMN =
  /finding|description|constraint|requirement|decision|statement|risk|issue|要件|規則|内容|説明|受け入れ|条件|設計|指摘|リスク|課題|制約/i;

// 文字列が ID だけか（例: `R-05`、`ADR-002`、`US1.1`）。
export function isId(text: string): boolean {
  return ID_ONLY.test(text);
}

// 表示用に Markdown の飾り（太字、コード、リンク）を外し、空白を詰める。
export function plain(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

// ID の後ろの区切り（`:`、`—`、`.` など）を外す。
function afterId(rest: string): string {
  return rest.replace(/^[\s.:：—–-]+/, "");
}

// 表の 1 行をセルに分ける。`\|` はセルの区切りとみなさない。
function cells(line: string): string[] {
  const parts = line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/);
  return parts.map((cell) => cell.replace(/\\\|/g, "|").trim());
}

function isTableSeparator(line: string | undefined): boolean {
  return line !== undefined && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);
}

// 見出しの深さ（`##` なら 2）。見出しでなければ 0。
function headingLevel(line: string): number {
  return /^(#{1,6})\s/.exec(line)?.[1].length ?? 0;
}

// 見出しや太字の行の下に続く本文。
// 見出しの下（level が 1 以上）は、同じかより浅い見出しの手前まで（小見出しは本文に含める）。
// 太字の下（level が 0）は、空行・見出し・次の箇条書き・表・太字の行の手前まで。
function followingBody(lines: string[], start: number, level: number): string {
  const out: string[] = [];
  let size = 0;
  for (let i = start; i < lines.length && size <= BODY_MAX; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) break;
    const h = headingLevel(line);
    if (level > 0) {
      if (h > 0 && h <= level) break;
    } else if (line.trim() === "" || h > 0 || /^[-*+]\s|^\d+\.\s|^\|/.test(line) || /^\*\*/.test(line)) {
      break;
    }
    const text = plain(line.replace(/^\s*[-*+]\s+/, "・").replace(/^#{1,6}\s+/, ""));
    if (text === "" || text === "---") continue;
    out.push(text);
    size += text.length;
  }
  const body = out.join("\n");
  return body.length > BODY_MAX ? `${body.slice(0, BODY_MAX)}…` : body;
}

function tableSummary(headers: string[], values: string[]): string {
  const index = headers.findIndex((h, i) => i > 0 && SUMMARY_COLUMN.test(h) && values[i]);
  if (index > 0) return values[index];
  let best = "";
  for (const value of values.slice(1)) if (value.length > best.length) best = value;
  return best;
}

// YAML の `- id: BR1.1` の下から、一言（statement / title / name / description）を探す。
function yamlSummary(lines: string[], start: number, indent: number): string {
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    const lineIndent = line.length - line.trimStart().length;
    if (lineIndent < indent || (/^\s*-\s/.test(line) && lineIndent <= indent)) break;
    const m = /^\s*(statement|title|name|description):\s*(.*)$/.exec(line);
    if (!m) continue;
    const value = m[2].trim();
    if (value !== "" && !/^[>|][-+]?$/.test(value)) return value.replace(/^["']|["']$/g, "");
    // 折り返しの書き方（`>` や `|`）は、続く深い行をつなぐ。
    const folded: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (next.trim() !== "" && next.length - next.trimStart().length <= lineIndent) break;
      folded.push(next.trim());
    }
    return folded.join(" ");
  }
  return "";
}

// Markdown の文書 1 つから ID を拾う。書いてある順に返す。
export function parseIds(text: string): IdEntry[] {
  const lines = text.split(/\r?\n/);
  const out: IdEntry[] = [];
  const push = (id: string, line: number, summary: string, fields: IdField[] = [], body?: string): void => {
    out.push({ id, line, summary: clip(plain(summary), SUMMARY_MAX), fields, ...(body ? { body } : {}) });
  };

  let fence = false;
  let headers: string[] | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (/^\s*```/.test(line)) {
      fence = !fence;
      headers = undefined;
      continue;
    }

    const yaml = /^(\s*)-?\s*id:\s*["']?([^"'\s]+)["']?\s*$/.exec(line);
    if (yaml && isId(yaml[2])) {
      push(yaml[2], i, yamlSummary(lines, i + 1, yaml[1].length));
      continue;
    }
    if (fence) continue;

    // 表。見出しの行（次の行が区切り）で、1 列目が ID を決める表かを決める。
    if (/^\s*\|/.test(line)) {
      if (isTableSeparator(lines[i + 1])) {
        const h = cells(line).map(plain);
        headers = ID_COLUMN.has(h[0]?.toLowerCase() ?? "") ? h : undefined;
        i++;
        continue;
      }
      if (headers) {
        const values = cells(line).map(plain);
        if (isId(values[0] ?? "")) {
          const fields = headers
            .slice(1)
            .map((label, k) => ({ label, value: values[k + 1] ?? "" }))
            .filter((f) => f.value !== "");
          push(values[0], i, tableSummary(headers, values), fields);
        }
      }
      continue;
    }
    headers = undefined;

    const heading = /^(#{2,6})\s+(.*)$/.exec(line);
    if (heading) {
      const title = heading[2].replace(/^[*_`]+/, "");
      const m = ID_HEAD.exec(title);
      if (m) push(m[1], i, afterId(title.slice(m[1].length)), [], followingBody(lines, i + 1, heading[1].length));
      continue;
    }

    const bold = /^\s*(?:[-*+]\s+|\d+\.\s+)?\*\*(.+?)\*\*(.*)$/.exec(line);
    if (bold) {
      const m = ID_HEAD.exec(bold[1]);
      if (m) {
        const summary = afterId(`${bold[1].slice(m[1].length)}${bold[2]}`);
        push(m[1], i, summary, [], followingBody(lines, i + 1, 0));
      }
      continue;
    }

    // 太字でない箇条書きは、ID の直後（括弧の注記があればその後）に `:` が来るものだけ。`- U2 の画面は…` のような言及は拾わない。
    const bullet = BULLET.exec(line);
    if (bullet) push(bullet[1], i, `${bullet[2]}${bullet[2] ? ": " : ""}${bullet[3]}`, [], followingBody(lines, i + 1, 0));
  }
  return out;
}

// 記録の中のディレクトリの並び。phase は AI-DLC の順、stage は aidlc-state.md の順に並べ、
// どちらでもないもの（unit や reviews など）は名前の順で後ろに置く。
const PHASE_ORDER = ["initialization", "ideation", "inception", "construction", "operation", "verification"];

export function sortDirNames(names: string[], stageOrder: string[]): string[] {
  const rank = (name: string): number => {
    const phase = PHASE_ORDER.indexOf(name.toLowerCase());
    if (phase >= 0) return phase;
    const stage = stageOrder.indexOf(name);
    return stage >= 0 ? 100 + stage : 10000;
  };
  return [...names].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

// 絞り込みに当たるか。ID の形だけを打ったときは ID が一致するものだけ、
// それ以外は ID の前方一致か、一言・列・本文に含むもの。大文字と小文字は区別しない。
export function matchesFilter(entry: IdEntry, query: string): boolean {
  const q = query.trim();
  if (q === "") return true;
  const id = entry.id.toLowerCase();
  const lower = q.toLowerCase();
  if (isId(q.toUpperCase())) return id === lower;
  if (id.startsWith(lower)) return true;
  const haystack = [entry.summary, entry.body ?? "", ...entry.fields.map((f) => f.value)].join("\n").toLowerCase();
  return haystack.includes(lower);
}
