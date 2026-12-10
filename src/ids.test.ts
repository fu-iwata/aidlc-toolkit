// 記録から ID を拾うロジックのテスト。`npm test` で実行する。
// フィクスチャは実データの書式を写した架空の文字列で、実際の記録は読まない。
import * as assert from "node:assert/strict";
import { test } from "node:test";
import { isId, matchesFilter, parseIds, plain, sortDirNames } from "./ids";

const RAID_LOG = `# RAID Log — 請求データ出力

| ID | Type | Description | Impact / likelihood | Response or next action | Owner | Status |
|---|---|---|---|---|---|---|
| R-01 | Risk | 会計システムの取り込み形式が決まっていない。 | High / Medium | 形式を合意する。 | プロダクトの担当 | Open |
| R-05 | Risk | 月末の件数の見積もりが無い。 | Medium / Medium | 小さく始めて測る。 | プロダクトの担当 | Open |
| A-01 | Assumption | 今の構成のまま作る。 | Medium | reverse engineering で確かめる。 | アーキテクチャの担当 | To validate |
`;

test("見出しの 1 列目が ID の表から、ID と列を拾う", () => {
  const ids = parseIds(RAID_LOG);
  assert.deepEqual(
    ids.map((e) => [e.id, e.line]),
    [
      ["R-01", 4],
      ["R-05", 5],
      ["A-01", 6],
    ],
  );
  const r05 = ids[1];
  // 一言は Description の列。
  assert.equal(r05.summary, "月末の件数の見積もりが無い。");
  assert.deepEqual(r05.fields[0], { label: "Type", value: "Risk" });
  assert.deepEqual(r05.fields.at(-1), { label: "Status", value: "Open" });
});

test("レビューの指摘の表は Finding の列を一言にする", () => {
  const review = `## Review

**Verdict:** NOT-READY

### Findings

| ID | Severity | Location | Finding | Required action | Status |
|---|---|---|---|---|---|
| R-01 | Major | intent-statement.md > Problem Statement | 確かめていない数字が事実として書かれている | 数字を消すか、[assumption] として移す。とても長い対応の説明がここに続く。 | New |
`;
  const [r01] = parseIds(review);
  assert.equal(r01.id, "R-01");
  assert.equal(r01.summary, "確かめていない数字が事実として書かれている");
});

test("他で決めた ID を並べた対応表（1 列目が Story や FR）は拾わない", () => {
  const text = `| Story | 要件 |
|---|---|
| US1.1 | FR1 |

| FR | 実装する Unit |
|---|---|
| FR1 | U1 |
`;
  assert.deepEqual(parseIds(text), []);
});

test("1 列目の見出しが Target ID や # の表も、ID を決める表として拾う", () => {
  const text = `| Target ID | Source | Expected | Verdict |
|---|---|---|---|
| T-01 | NFR1.1 | 外から見た動きが変わらない | OK |

| # | 場所 | 内容 |
|---|---|---|
| K1 | export.ts | 出力の旗が判定されない |
`;
  assert.deepEqual(
    parseIds(text).map((e) => [e.id, e.summary]),
    [
      ["T-01", "外から見た動きが変わらない"],
      ["K1", "出力の旗が判定されない"],
    ],
  );
});

test("太字でない箇条書きは、ID の直後に : が来るものだけを拾う", () => {
  const text = `- O3: 1 ファイルのサイズの上限は設計で決める。
- AC-1（FR-8）: Given 詳細を開く、Then 「アップロード中」と出る。
- U2 の画面の文言は、後で決める。
- M1.7 Given 届かない, Then 503。
`;
  assert.deepEqual(
    parseIds(text).map((e) => [e.id, e.summary]),
    [
      ["O3", "1 ファイルのサイズの上限は設計で決める。"],
      ["AC-1", "（FR-8）: Given 詳細を開く、Then 「アップロード中」と出る。"],
    ],
  );
});

test("表の中の太字やコードの飾りと、エスケープした | を扱う", () => {
  const text = `| ID | 制約 |
|---|---|
| **C-02** | \`ap-northeast-1\` を使う。a \\| b のどちらか |
`;
  const [c02] = parseIds(text);
  assert.equal(c02.id, "C-02");
  assert.equal(c02.summary, "ap-northeast-1 を使う。a | b のどちらか");
});

test("見出しの ID と、同じかより浅い見出しまでの本文を拾う", () => {
  const text = `# 決めたこと

## ADR-001: 出力処理を 1 つにまとめる

**Status:** Proposed

### Context

形式と保管の規則を揃えたい。

## ADR-002 — 出力ファイルは版付きで置く

本文。
`;
  const ids = parseIds(text);
  assert.deepEqual(
    ids.map((e) => [e.id, e.summary, e.line]),
    [
      ["ADR-001", "出力処理を 1 つにまとめる", 2],
      ["ADR-002", "出力ファイルは版付きで置く", 10],
    ],
  );
  assert.equal(ids[0].body, "Status: Proposed\nContext\n形式と保管の規則を揃えたい。");
  assert.equal(ids[1].body, "本文。");
});

test("質問（## Q1. …）とストーリー（### US1.1 …）の見出しを拾う", () => {
  const text = `## Q1. 会計システムにはどの形式で渡しますか？

A. CSV

### US1.1 月を選んで CSV を受け取る（Must Have）
`;
  assert.deepEqual(
    parseIds(text).map((e) => [e.id, e.summary]),
    [
      ["Q1", "会計システムにはどの形式で渡しますか？"],
      ["US1.1", "月を選んで CSV を受け取る（Must Have）"],
    ],
  );
});

test("太字で始まる行の ID を拾う", () => {
  const text = `- **FR1 — CSV 出力 (Must):** 月ごとの請求データを CSV で出力する。
- **FR1.1** 期間で絞り込める。
- **AC1（FR1）**: Given 月を選ぶ、Then CSV が届く。

**AC1.1.1 — 有効な月を選ぶ**
Given: 月が正しい。
When: 出力する。

- **Q1=A**: 回答のメモなので拾わない。
- **Verdict:** ID ではないので拾わない。
`;
  const ids = parseIds(text);
  assert.deepEqual(
    ids.map((e) => [e.id, e.summary]),
    [
      ["FR1", "CSV 出力 (Must): 月ごとの請求データを CSV で出力する。"],
      ["FR1.1", "期間で絞り込める。"],
      ["AC1", "（FR1）: Given 月を選ぶ、Then CSV が届く。"],
      ["AC1.1.1", "有効な月を選ぶ"],
    ],
  );
  assert.equal(ids[3].body, "Given: 月が正しい。\nWhen: 出力する。");
  // 箇条書きの次の項目は本文に入れない。
  assert.equal(ids[0].body, undefined);
});

test("コードブロックの中は YAML の id だけを拾い、statement を一言にする", () => {
  const text = `# Rules

\`\`\`yaml
unit: u1-export
business_rules:
  - id: BR1.1
    statement: Export request must name a month.
    category: validation
  - id: BR1.2
    statement: >
      Re-export keeps the previous
      file as an older version.
## R-09 コードブロックの中の見出しは拾わない
\`\`\`
`;
  assert.deepEqual(
    parseIds(text).map((e) => [e.id, e.summary, e.line]),
    [
      ["BR1.1", "Export request must name a month.", 5],
      ["BR1.2", "Re-export keeps the previous file as an older version.", 8],
    ],
  );
});

test("ID の形", () => {
  for (const id of ["R-05", "C-03", "ADR-002", "FR1", "FR1.1", "US1.1", "AC1.1.1", "Q29-2", "NFR4.1", "BR1"]) {
    assert.ok(isId(id), id);
  }
  for (const text of ["R-", "Risk", "Neo4j", "r-05", "R-05a", "1-2"]) {
    assert.ok(!isId(text), text);
  }
});

test("plain は Markdown の飾りとリンクを外す", () => {
  assert.equal(plain("**太字** と `code` と [リンク](a.md)<br>改行"), "太字 と code と リンク 改行");
});

test("phase は AI-DLC の順、stage は aidlc-state.md の順、それ以外は名前の順で後ろ", () => {
  assert.deepEqual(sortDirNames(["verification", "construction", "ideation", "inception"], []), [
    "ideation",
    "inception",
    "construction",
    "verification",
  ]);
  assert.deepEqual(
    sortDirNames(["reviews", "scope-definition", "feasibility", "intent-capture"], [
      "intent-capture",
      "feasibility",
      "scope-definition",
    ]),
    ["intent-capture", "feasibility", "scope-definition", "reviews"],
  );
});

test("ID の形で絞ると ID が一致するものだけ、言葉なら一言や列の中も探す", () => {
  const [r01, r05, a01] = parseIds(RAID_LOG);
  const fr05 = { id: "FR-05", line: 0, summary: "", fields: [] };
  // r-05 は R-05 だけに当たる（FR-05 や、文中で R-05 に触れたものには当たらない）。
  assert.ok(matchesFilter(r05, "r-05"));
  assert.ok(!matchesFilter(fr05, "R-05"));
  assert.ok(!matchesFilter(r01, "R-05"));
  // ID の頭だけなら前方一致。
  assert.ok(matchesFilter(r01, "R-"));
  assert.ok(!matchesFilter(a01, "R-"));
  // 言葉は一言と列から探す。
  assert.ok(matchesFilter(r05, "見積もり"));
  assert.ok(matchesFilter(a01, "to validate"));
  assert.ok(matchesFilter(a01, ""));
});
