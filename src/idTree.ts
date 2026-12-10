// アクティビティバーの ID 一覧（TreeView）。読み取り専用で、記録を変えない。
// Claude が R-05、C-03、ADR-002 のように ID だけで話すときに、その中身をたどれるようにする。
// intent → phase → stage（unit）→ 文書 → ID の順に並べ、ID を押すとその文書のその行を開く。
// ID の拾い方は ids.ts にある。intent の中身は、開いたとき（か絞り込んだとき）に初めて読む。
import * as path from "node:path";
import * as vscode from "vscode";
import { type IdEntry, matchesFilter, parseIds, sortDirNames } from "./ids";
import { type Folder } from "./intentTree";
import { parseStateMd } from "./intents";
import { describeError, intentsDir, listDir, readActiveSpace, readText } from "./records";

// 読まないディレクトリ。archive は作り直す前の成果物、audit は使用量の記録。
const SKIP_DIRS = new Set(["archive", "audit"]);

type IdDoc = {
  // intent のディレクトリからの相対パス（区切りは /）。
  rel: string;
  file: string;
  entries: IdEntry[];
};

type IntentRef = { folder: Folder; name: string; dir: string; active: boolean };
type IntentIds = { docs: IdDoc[]; stageOrder: string[]; mdCount: number; error?: string };
type FolderSnapshot = { folder: Folder; intents: IntentRef[]; error?: string };

export type Node =
  | { kind: "folder"; snapshot: FolderSnapshot }
  // count は絞り込み中だけ入れる（当たった ID の数）。
  | { kind: "intent"; intent: IntentRef; count?: number }
  | { kind: "dir"; intent: IntentRef; rel: string }
  | { kind: "doc"; intent: IntentRef; doc: IdDoc }
  | { kind: "id"; intent: IntentRef; doc: IdDoc; entry: IdEntry; index: number }
  | { kind: "note"; intent: IntentRef; text: string };

// intent の中の Markdown を全部読み、ID を拾う。archive と audit、隠しディレクトリは読まない。
// シンボリックリンクはたどらない（readdir の種類がファイルでもディレクトリでもないので飛ばされる）。
async function loadIntent(dir: string): Promise<IntentIds> {
  const docs: IdDoc[] = [];
  let mdCount = 0;
  const walk = async (abs: string, rel: string): Promise<void> => {
    const entries = await listDir(abs);
    const files = entries.filter((e) => e.isFile() && e.name.endsWith(".md"));
    mdCount += files.length;
    const parsed = await Promise.all(
      files.map(async (e) => {
        const file = path.join(abs, e.name);
        const text = (await readText(file)) ?? "";
        return { rel: rel ? `${rel}/${e.name}` : e.name, file, entries: parseIds(text) };
      }),
    );
    docs.push(...parsed.filter((d) => d.entries.length > 0));
    for (const e of entries) {
      if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) {
        await walk(path.join(abs, e.name), rel ? `${rel}/${e.name}` : e.name);
      }
    }
  };
  await walk(dir, "");
  const stateText = await readText(path.join(dir, "aidlc-state.md"));
  const stageOrder = stateText ? parseStateMd(stateText).stages.map((s) => s.slug) : [];
  return { docs, stageOrder, mdCount };
}

// 作業中の space の intent のディレクトリ。作業中の intent を先頭に、あとは新しい順。
async function listIntents(folder: Folder): Promise<IntentRef[]> {
  const dir = intentsDir(folder.root, await readActiveSpace(folder.root));
  const active = (await readText(path.join(dir, "active-intent")))?.trim();
  const names = (await listDir(dir))
    .filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith("."))
    .map((e) => e.name);
  return names
    .map((name) => ({ folder, name, dir: path.join(dir, name), active: name === active }))
    .sort((a, b) => Number(b.active) - Number(a.active) || b.name.localeCompare(a.name));
}

export class IdTreeProvider implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  private snapshots: FolderSnapshot[] = [];
  // intent のディレクトリ → 読んだ ID。読みかけのときは Promise のまま持つ。
  private cache = new Map<string, Promise<IntentIds>>();
  private filter = "";
  // 「この intent だけ」にしたときの intent のディレクトリ。
  private scope: string | undefined;
  // 絞り込みを変えるたびに増やし、行の id を変えて、開き方（展開の状態）を作り直す。
  private generation = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly folders: () => Promise<Folder[]>) {}

  // intent の一覧を読み直す。読めなかったフォルダがあれば理由を返す（ビューのメッセージに出す）。
  async reload(): Promise<string | undefined> {
    const folders = await this.folders();
    this.snapshots = await Promise.all(
      folders.map(async (folder): Promise<FolderSnapshot> => {
        try {
          return { folder, intents: await listIntents(folder) };
        } catch (err) {
          return { folder, intents: [], error: describeError(err) };
        }
      }),
    );
    this.cache.clear();
    this.changed.fire(undefined);
    const errors = this.snapshots.filter((s) => s.error);
    if (errors.length === 0) return undefined;
    return this.snapshots.length > 1 ? errors.map((s) => `${s.folder.name}: ${s.error}`).join("。") : errors[0].error;
  }

  // 記録が変わったら、その intent の読んだ ID を捨てる。intent が分からないときは全部捨てる。
  // まとめて 1 回だけ出し直す。
  invalidate(file: string | undefined): void {
    const hit = file && [...this.cache.keys()].find((dir) => file.startsWith(dir + path.sep));
    if (hit) this.cache.delete(hit);
    else this.cache.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.changed.fire(undefined), 1000);
  }

  get filterText(): string {
    return this.filter;
  }

  // 「この intent だけ」にしている intent。していなければ undefined。
  get scopeIntent(): IntentRef | undefined {
    return this.allIntents().find((intent) => intent.dir === this.scope);
  }

  setFilter(text: string): void {
    this.filter = text.trim();
    this.generation++;
    this.changed.fire(undefined);
  }

  // 出す intent を 1 つにする。undefined ならすべての intent。
  setScope(dir: string | undefined): void {
    this.scope = dir;
    this.generation++;
    this.changed.fire(undefined);
  }

  // intent ごとの、絞り込みに当たった ID の数（「この intent だけ」は考えない）。全部の intent を読む。
  async matchCounts(): Promise<{ intent: IntentRef; count: number }[]> {
    const out: { intent: IntentRef; count: number }[] = [];
    for (const intent of this.allIntents()) {
      const docs = await this.visibleDocs(intent);
      out.push({ intent, count: docs.reduce((n, doc) => n + doc.entries.length, 0) });
    }
    return out;
  }

  private allIntents(): IntentRef[] {
    return this.snapshots.flatMap((s) => s.intents);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.changed.dispose();
  }

  private load(intent: IntentRef): Promise<IntentIds> {
    let p = this.cache.get(intent.dir);
    if (!p) {
      p = loadIntent(intent.dir).catch((err) => ({ docs: [], stageOrder: [], mdCount: 0, error: describeError(err) }));
      this.cache.set(intent.dir, p);
    }
    return p;
  }

  // 絞り込みに当たる文書だけにする（ID も当たるものだけ）。
  private async visibleDocs(intent: IntentRef): Promise<IdDoc[]> {
    const { docs } = await this.load(intent);
    if (!this.filter) return docs;
    return docs
      .map((doc) => ({ ...doc, entries: doc.entries.filter((e) => matchesFilter(e, this.filter)) }))
      .filter((doc) => doc.entries.length > 0);
  }

  private key(...parts: string[]): string {
    return [String(this.generation), ...parts].join("\u0000");
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const open = this.filter ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed;

    if (node.kind === "folder") {
      const item = new vscode.TreeItem(node.snapshot.folder.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = this.key("folder", node.snapshot.folder.root);
      item.iconPath = new vscode.ThemeIcon(node.snapshot.error ? "warning" : "root-folder");
      item.description = node.snapshot.error;
      item.tooltip = node.snapshot.folder.root;
      return item;
    }

    if (node.kind === "intent") {
      const { intent } = node;
      // 絞り込み中は、intent を閉じたまま件数を並べ、どの intent を見るか選べるようにする。
      // 作業中の intent と、「この intent だけ」にした intent は開く。
      const expanded = intent.active || intent.dir === this.scope;
      const item = new vscode.TreeItem(
        intent.name,
        expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = this.key("intent", intent.dir);
      const notes = [intent.active ? "作業中" : "", node.count !== undefined ? `${node.count} 件` : ""].filter(Boolean);
      item.description = notes.length > 0 ? notes.join(" · ") : undefined;
      item.iconPath = new vscode.ThemeIcon(intent.active ? "target" : "folder");
      item.tooltip = intent.dir;
      item.contextValue = intent.dir === this.scope ? "idIntentScoped" : "idIntent";
      return item;
    }

    if (node.kind === "dir") {
      const item = new vscode.TreeItem(path.posix.basename(node.rel), open);
      item.id = this.key("dir", node.intent.dir, node.rel);
      item.iconPath = new vscode.ThemeIcon("folder");
      item.tooltip = node.rel;
      return item;
    }

    if (node.kind === "doc") {
      const item = new vscode.TreeItem(path.posix.basename(node.doc.rel), open);
      item.id = this.key("doc", node.intent.dir, node.doc.rel);
      item.resourceUri = vscode.Uri.file(node.doc.file);
      item.iconPath = vscode.ThemeIcon.File;
      item.description = `${node.doc.entries.length} 件`;
      item.tooltip = node.doc.rel;
      item.contextValue = "idDoc";
      return item;
    }

    if (node.kind === "note") {
      const item = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon("info");
      return item;
    }

    const { entry, doc } = node;
    const item = new vscode.TreeItem(entry.id, vscode.TreeItemCollapsibleState.None);
    item.id = this.key("id", node.intent.dir, doc.rel, String(node.index));
    item.description = entry.summary;
    item.tooltip = idTooltip(entry, doc.rel);
    item.iconPath = new vscode.ThemeIcon("symbol-key");
    item.contextValue = "idEntry";
    item.command = { command: "aidlcToolkit.ids.open", title: "ID の場所を開く", arguments: [doc.file, entry.line] };
    return item;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      // フォルダが 1 つなら見出しを挟まない。
      if (this.snapshots.length === 1) return this.intentNodes(this.snapshots[0]);
      return this.snapshots
        .filter((s) => s.error || s.intents.length > 0)
        .map((snapshot) => ({ kind: "folder" as const, snapshot }));
    }

    if (node.kind === "folder") return this.intentNodes(node.snapshot);

    if (node.kind === "intent" || node.kind === "dir") {
      const intent = node.intent;
      const ids = await this.load(intent);
      if (ids.error) return [{ kind: "note", intent, text: ids.error }];
      const docs = await this.visibleDocs(intent);
      if (node.kind === "intent" && docs.length === 0) {
        if (this.filter) return [];
        // 黙って空にしない。Markdown はあるのに ID を 1 つも拾えないときは、書式を読めない可能性を出す。
        const text =
          ids.mdCount > 0
            ? "ID を拾えませんでした。書式を読めないか、ID を使う記録がまだありません"
            : "記録（Markdown）がありません";
        return [{ kind: "note", intent, text }];
      }
      const base = node.kind === "dir" ? `${node.rel}/` : "";
      const subdirs = new Set<string>();
      const here: IdDoc[] = [];
      for (const doc of docs) {
        if (!doc.rel.startsWith(base)) continue;
        const rest = doc.rel.slice(base.length);
        const slash = rest.indexOf("/");
        if (slash < 0) here.push(doc);
        else subdirs.add(rest.slice(0, slash));
      }
      // フォルダ（phase や stage）を先に、文書を後に。エクスプローラーと同じ。
      return [
        ...sortDirNames([...subdirs], ids.stageOrder).map((name) => ({ kind: "dir" as const, intent, rel: base + name })),
        ...here.sort((a, b) => a.rel.localeCompare(b.rel)).map((doc) => ({ kind: "doc" as const, intent, doc })),
      ];
    }

    if (node.kind === "doc") {
      return node.doc.entries.map((entry, index) => ({ kind: "id" as const, intent: node.intent, doc: node.doc, entry, index }));
    }

    return [];
  }

  // 「この intent だけ」のときはその intent だけを出す。絞り込み中は、当たる ID が無い intent を出さず、件数を付ける。
  private async intentNodes(snapshot: FolderSnapshot): Promise<Node[]> {
    const intents = snapshot.intents.filter((intent) => !this.scope || intent.dir === this.scope);
    if (!this.filter) return intents.map((intent) => ({ kind: "intent" as const, intent }));
    const nodes = await Promise.all(
      intents.map(async (intent) => {
        const docs = await this.visibleDocs(intent);
        return { kind: "intent" as const, intent, count: docs.reduce((n, doc) => n + doc.entries.length, 0) };
      }),
    );
    return nodes.filter((node) => node.count > 0);
  }
}

// ID の行の tooltip。表なら列の見出しと値、見出しや太字なら続く本文を出す。中身は文字として出す（Markdown として解釈しない）。
function idTooltip(entry: IdEntry, rel: string): vscode.MarkdownString {
  const tip = new vscode.MarkdownString();
  tip.appendMarkdown("**");
  tip.appendText(entry.id);
  tip.appendMarkdown("**");
  if (entry.summary) tip.appendText(`  ${entry.summary}`);
  tip.appendMarkdown("\n\n");
  for (const field of entry.fields) {
    tip.appendMarkdown("**");
    tip.appendText(field.label);
    tip.appendMarkdown("**: ");
    tip.appendText(field.value);
    tip.appendMarkdown("\n\n");
  }
  if (entry.body) {
    for (const line of entry.body.split("\n")) {
      tip.appendText(line);
      tip.appendMarkdown("\n\n");
    }
  }
  tip.appendMarkdown("---\n\n");
  tip.appendText(`${rel}:${entry.line + 1}`);
  return tip;
}

// 右クリックやボタンから、ID 一覧をその intent だけにする。
export function scopeOf(node: Node): string | undefined {
  return node.kind === "intent" ? node.intent.dir : undefined;
}

// 右クリックから、ID をクリップボードにコピーする。
export async function copyId(node: Node): Promise<void> {
  if (node.kind !== "id") return;
  await vscode.env.clipboard.writeText(node.entry.id);
  void vscode.window.setStatusBarMessage(`コピーしました: ${node.entry.id}`, 3000);
}

// ID の場所（文書のその行）を開く。
export async function openAt(file: string, line: number): Promise<void> {
  const position = new vscode.Position(line, 0);
  await vscode.window.showTextDocument(vscode.Uri.file(file), {
    preview: true,
    selection: new vscode.Range(position, position),
  });
}
