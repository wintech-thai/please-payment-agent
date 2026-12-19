/**
 * rlbotline Worker — Bank transaction parser
 *
 * Parses a bank-OA flex message (msg.text = stringified flex JSON, see
 * event-router's flex extraction) into a structured `BankTx`. Together with
 * `shouldForwardOaMessage()` it forms the bank-OA forward filter — active only
 * when FILTER_EVENT is set, and failing open for OAs whose templates we don't
 * know yet (see that function's doc).
 *
 * Label/value extraction relies on the observed SCB Connect + Krungthai
 * Connext templates (captured in `.req/`): a value text-node always directly
 * follows its label text-node in document order.
 *
 * KBank LIVE keeps the direction header but prints the amount unsigned, under
 * a "จำนวนเงิน" label — the generic reader falls back to that row.
 *
 * GSB Now shares that label/value shape but has neither a direction header nor
 * a signed amount, so it gets its own reader (`parseGsbTx`).
 */

export interface BankTx {
  event: "bank_tx";
  /** Filterable event name — matched against FILTER_EVENT. */
  eventType: "tx_in" | "tx_out";
  direction: "in" | "out";
  /** Transaction amount, always positive (sign lives in `direction`). */
  amount: number;
  /** "SCB" | "KTB" | "GSB" | … — mapped from the OA name; falls back to the raw chat name. */
  bank: string;
  chatName: string;
  /** Unix ms — receive time at the worker. */
  receivedAt: number;
  /** "ยอดเงินที่ใช้ได้" / "ยอดที่ใช้ได้" — present only when the bank sent it. */
  balance?: number;
  /** Our account (abbreviated, as the bank displays it). */
  account?: string;
  /** บัญชีผู้โอน (เลขบัญชีล้วน ไม่มีชื่อธนาคาร) — in: "จากบัญชี" (counterparty), out: our account. */
  sourceAccount?: string;
  /** บัญชีผู้รับ (เลขบัญชีล้วน ไม่มีชื่อธนาคาร) — in: our account, out: "ไปยังบัญชี" (counterparty). */
  destinationAccount?: string;
  /** ธนาคารต้นทาง — our bank (out) or detected from the counterparty text (in); "unknown" when undetectable. */
  sourceBank: string;
  /** ธนาคารปลายทาง — our bank (in) or detected from the counterparty/memo text (out); "unknown" when undetectable. */
  destinationBank: string;
  /** ชื่อผู้โอน — "ผู้โอน" (KTB in). */
  sourceAccountName?: string;
  /** ชื่อผู้รับ — "ผู้รับโอน" (KTB out). */
  destinationAccountName?: string;
  /** "ประเภท" (KTB) / "รายการ" (SCB out). */
  memo?: string;
  /** Bank-formatted date string, not normalized. */
  txDate?: string;
}

/** Collect `.text` of every flex text-node in document order. */
function collectTexts(node: unknown, out: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectTexts(item, out);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const obj = node as Record<string, unknown>;
  if (obj["type"] === "text" && typeof obj["text"] === "string") {
    out.push(obj["text"]);
  }
  for (const value of Object.values(obj)) collectTexts(value, out);
}

/** "19,116.39 บาท" / "+2,000.00" → 19116.39 / 2000 (undefined when not numeric). */
function parseAmount(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const cleaned = value.replace(/[^\d.]/g, "");
  if (!cleaned) return undefined;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : undefined;
}

/** Bank-name tokens (EN codes + Thai names) → normalized bank code. */
const BANK_PATTERNS: Array<[RegExp, string]> = [
  [/line\s*bk/i, "LINEBK"], // before kbank: LINE BK is a KBank product but its own OA/template
  [/scb|ไทยพาณิชย์/i, "SCB"],
  [/ktb|krungthai|กรุงไทย/i, "KTB"],
  [/kbank|กสิกร/i, "KBANK"],
  [/bbl|กรุงเทพ/i, "BBL"],
  [/bay|กรุงศรี/i, "BAY"],
  [/ttb|ทหารไทย/i, "TTB"],
  [/gsb|ออมสิน/i, "GSB"],
];

/** First bank code found in the text, or null. */
function detectBank(s: string | undefined): string | null {
  if (!s) return null;
  for (const [re, code] of BANK_PATTERNS) if (re.test(s)) return code;
  return null;
}

/** Remove bank-name tokens from an account string ("SCB XX9148" → "XX9148"). */
function stripBankTokens(s: string): string {
  return s
    .replace(/\b(SCB|KTB|Krungthai|KBANK|BBL|BAY|TTB|GSB)\b/gi, "")
    .replace(/ไทยพาณิชย์|กรุงไทย|กสิกร(ไทย)?|กรุงเทพ|กรุงศรี(อยุธยา)?|ทหารไทย(ธนชาต)?|ออมสิน/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** KBank masks the whole account, dashes included: "xxx-x-x0133-x". */
const MASKED_ACCOUNT = /^[\dXx]+(?:-[\dXx]+){2,}$/;

/**
 * Split an account string into number + holder name after stripping bank
 * tokens: "SUEBPONG MONS X-3090\nกรุงไทย" → { account: "X-3090", name:
 * "SUEBPONG MONS" }. No masked-number token found → whole string as account.
 */
function splitAccount(s: string): { account: string; name?: string } {
  // LINE BK: "Main Account(xxx-x-x1329-x)" → account in parens, label outside.
  const paren = s.match(/^(.*?)\s*\(([\dXx]+(?:-[\dXx]+)+)\)\s*$/);
  if (paren) return { account: paren[2]!, name: paren[1]!.trim() || undefined };
  const cleaned = stripBankTokens(s);
  // A dash-segmented mask is the account itself — never carve a token out of it.
  if (MASKED_ACCOUNT.test(cleaned)) return { account: cleaned };
  const m = cleaned.match(/[Xx]+-?\d+/);
  if (!m) return { account: cleaned };
  const name = cleaned.replace(m[0], "").replace(/\s+/g, " ").trim();
  return { account: m[0], name: name || undefined };
}

/** Value text-node that directly follows the label matching `label`. */
function valueAfterIn(trimmed: string[], label: RegExp): string | undefined {
  const i = trimmed.findIndex((t) => label.test(t));
  return i >= 0 ? trimmed[i + 1] : undefined;
}

/** "7 ก.ย. 69 14:13 น." — an unlabelled Thai date+time line. */
const BARE_DATE = /^\d{1,2}\s+\S+\s+\d{2,4}\s+\d{1,2}:\d{2}/;

/** The date line some banks place directly under the direction header. */
function dateAfterHeader(trimmed: string[], header: string): string | undefined {
  const next = trimmed[trimmed.indexOf(header) + 1];
  return next && BARE_DATE.test(next) ? next.replace(/\s+/g, " ") : undefined;
}

/** "ยอดที่ใช้ได้" / "ยอดเงินคงเหลือ" — the remaining-balance row, when sent. */
const BALANCE_LABEL = /^ยอด(เงิน)?(ที่ใช้ได้|คงเหลือ)$/;

/** GSB writes an account as bank code + masked number: "SCBA 0003XXXX9148". */
const GSB_ACCOUNT = /^([A-Za-z]{3,4})\s+([\dXx]{6,})$/;

function parseGsbAccount(raw: string | undefined): { account?: string; bank?: string } {
  const m = raw?.match(GSB_ACCOUNT);
  if (!m) return {};
  return { account: m[2], bank: detectBank(m[1]) ?? undefined };
}

/**
 * Direction of a GSB bubble. GSB labels the counterparty "เข้าบัญชี" in BOTH
 * directions (there is no "ไปยังบัญชี" row), so the label carries no direction.
 * Two independent signals do, and they must agree:
 *  - which side holds the GSB account, since the OA only notifies its own
 *    account holder — "จากบัญชี" is ours → money out
 *  - the amount sign: "-5,000.04 บาท" = out, "21.91 บาท" (unsigned) = in
 *
 * A GSB→GSB transfer has no usable side signal and rides on the sign alone.
 * Neither side GSB, or the two signals disagreeing, returns null — which keeps
 * the message forwarded unfiltered rather than mislabelled.
 */
function gsbDirection(
  sourceBank: string | undefined,
  destinationBank: string | undefined,
  negative: boolean,
): "in" | "out" | null {
  const bySign = negative ? "out" : "in";
  const ourSource = sourceBank === "GSB";
  const ourDestination = destinationBank === "GSB";
  if (!ourSource && !ourDestination) return null;
  if (ourSource && ourDestination) return bySign;
  const bySide = ourDestination ? "in" : "out";
  return bySide === bySign ? bySide : null;
}

/**
 * GSB Now template: label/value rows only — no "เงินเข้า" header, so the
 * generic reader below can't touch it. See `gsbDirection` for how in/out is
 * recovered without a direction header.
 */
function parseGsbTx(chatName: string, trimmed: string[], receivedAt: number): BankTx | null {
  const v = (label: RegExp): string | undefined => valueAfterIn(trimmed, label);

  const source = parseGsbAccount(v(/^จากบัญชี$/));
  const destination = parseGsbAccount(v(/^เข้าบัญชี$/));

  const amountRaw = v(/^จำนวนเงิน$/);
  const amount = parseAmount(amountRaw);
  if (amount === undefined || amount <= 0) return null;

  const direction = gsbDirection(source.bank, destination.bank, /^-/.test(amountRaw!.trim()));
  if (!direction) return null;

  const tx: BankTx = {
    event: "bank_tx",
    eventType: direction === "in" ? "tx_in" : "tx_out",
    direction,
    amount,
    bank: "GSB",
    chatName,
    receivedAt,
    sourceBank: source.bank ?? "unknown",
    destinationBank: destination.bank ?? "unknown",
  };
  if (source.account) tx.sourceAccount = source.account;
  if (destination.account) tx.destinationAccount = destination.account;
  // Our side of the transfer — GSB is the OA, so it's whichever side is GSB.
  const account = direction === "in" ? destination.account : source.account;
  if (account) tx.account = account;

  const txDate = v(/^วันที่\s*\/\s*เวลา$/);
  if (txDate) tx.txDate = txDate;
  const balance = parseAmount(v(BALANCE_LABEL));
  if (balance !== undefined) tx.balance = balance;

  return tx;
}

/**
 * Bank code for OAs whose message templates we can parse WELL ENOUGH TO DROP
 * the rest; null = unknown pattern. Narrower than `detectBank()` on the chat
 * name: this gates the FILTER_EVENT drop (see `shouldForwardOaMessage`), so an
 * OA we can recognize by name but not fully parse must stay null and keep
 * failing open — KBank is here, and GSB too: both tx directions parse now, but
 * we have no captured GSB promo/rich-menu message proving the drop is safe.
 */
export function knownBank(chatName: string): "SCB" | "KTB" | null {
  if (/scb/i.test(chatName)) return "SCB";
  if (/krungthai|ktb/i.test(chatName)) return "KTB";
  return null;
}

/**
 * OA forward gate:
 * - FILTER_EVENT unset → forward every message (no filtering at all)
 * - FILTER_EVENT set:
 *   - parsed tx → forward only when its eventType is listed
 *   - known-bank OA but not a tx (promo / rich-menu text) → drop
 *   - unknown-pattern OA → fail open, forward every message
 */
export function shouldForwardOaMessage(
  chatName: string,
  tx: BankTx | null,
  filterEvent: string[],
): boolean {
  if (filterEvent.length === 0) return true;
  if (tx) return filterEvent.includes(tx.eventType);
  return knownBank(chatName) === null;
}

export function parseBankTx(
  chatName: string,
  text: string,
  receivedAt: number,
): BankTx | null {
  let flex: unknown;
  let texts: string[];
  try {
    flex = JSON.parse(text);
    texts = [];
    collectTexts(flex, texts);
  } catch {
    // Plain text (rich-menu taps etc.) — no direction header, filtered below.
    flex = undefined;
    texts = [text];
  }
  const trimmed = texts.map((t) => t.trim());

  // GSB Now needs its own reader — it has none of the markers checked below.
  if (detectBank(chatName) === "GSB") return parseGsbTx(chatName, trimmed, receivedAt);

  // Direction header: SCB "รายการเงินเข้า/ออก", KTB "เงินเข้า/ออก". Exact match
  // so promo copy mentioning transfers can't slip through.
  // LINE BK Alerts: "Deposit"/"Withdraw/Transfer" (EN) or "ฝาก/รับเงิน"/"ถอน/โอนเงิน" (TH).
  const header = trimmed.find((t) => /^((รายการ)?เงิน(เข้า|ออก)|Deposit|Withdraw\/Transfer|ฝาก\/รับเงิน|ถอน\/โอนเงิน)$/.test(t));
  if (!header) return null;
  const direction = /เข้า$|^Deposit$|^ฝาก/.test(header) ? "in" : "out";

  const valueAfter = (label: RegExp): string | undefined => valueAfterIn(trimmed, label);

  // SCB/KTB sign the amount ("+2,000.00"); KBank LIVE prints it unsigned
  // ("15.00 บาท") and leaves the direction to the header alone — so fall back
  // to the "จำนวนเงิน" row, which only a real tx bubble carries.
  const amount =
    parseAmount(trimmed.find((t) => /^[+-][\d,]+(\.\d+)?/.test(t))) ??
    parseAmount(valueAfter(/^จำนวนเงิน$/)) ??
    parseAmount(trimmed.find((t) => /^฿\s*[\d,]+(\.\d+)?$/.test(t))) ?? // LINE BK EN "฿20.00"
    parseAmount(trimmed.find((t) => /^[\d,]+(\.\d+)?\s*บาท$/.test(t))); // LINE BK TH "10.00 บาท"
  if (amount === undefined || amount <= 0) return null;

  // Which bank sent this — from the OA's own display name, so an OA we can
  // name but not parse yet (GSB Now, KBank LIVE) still reports a bank code.
  const bank = detectBank(chatName) ?? chatName;

  const tx: BankTx = {
    event: "bank_tx",
    eventType: direction === "in" ? "tx_in" : "tx_out",
    direction,
    amount,
    bank,
    chatName,
    receivedAt,
    sourceBank: "unknown",
    destinationBank: "unknown",
  };

  const balance = parseAmount(valueAfter(BALANCE_LABEL));
  if (balance !== undefined) tx.balance = balance;

  const memo = valueAfter(/^(ประเภท|รายการ)$/);

  // in: money flows จากบัญชี (source) → เข้าบัญชี (ours, destination)
  // out: money flows จากบัญชี (ours, source) → ไปยังบัญชี (destination)
  const sourceRaw = valueAfter(/^(จากบัญชี|From account)$/i);
  const destinationRaw =
    direction === "in"
      ? valueAfter(/^(เข้าบัญชี|To Account)$/)
      : valueAfter(/^(ไปยังบัญชี|To Account)$/);
  const source = sourceRaw ? splitAccount(sourceRaw) : undefined;
  const destination = destinationRaw ? splitAccount(destinationRaw) : undefined;
  if (source?.account) tx.sourceAccount = source.account;
  if (destination?.account) tx.destinationAccount = destination.account;

  // Our side's bank is the OA itself; the counterparty bank is detected from
  // its account text (falling back to memo — SCB out only names the target
  // bank inside "รายการ", e.g. "DSC-โอนไป KTB x3090 ...").
  tx.sourceBank =
    (direction === "in" ? detectBank(sourceRaw) : detectBank(chatName)) ?? "unknown";
  tx.destinationBank =
    (direction === "in" ? detectBank(chatName) : detectBank(destinationRaw ?? memo)) ?? "unknown";

  const account = direction === "in" ? destination?.account : source?.account;
  if (account) tx.account = account;

  // Explicit ผู้โอน/ผู้รับโอน label (KTB) wins; else the holder name embedded
  // in the account text (SCB in: "SUEBPONG MONS X-3090").
  const sourceAccountName = valueAfter(/^ผู้โอน$/) ?? source?.name;
  if (sourceAccountName) tx.sourceAccountName = sourceAccountName;
  const destinationAccountName = valueAfter(/^ผู้รับโอน$/) ?? destination?.name;
  if (destinationAccountName) tx.destinationAccountName = destinationAccountName;

  if (memo) tx.memo = memo;

  // KBank has no date label — the date sits in the header box, right after the
  // direction line ("รายการเงินเข้า" → "7 ก.ย. 69 14:13 น.").
  const txDate =
    valueAfter(/^(วันที่\s*\/\s*เวลา|วันที่ทำรายการ)$/) ??
    dateAfterHeader(trimmed, header) ??
    trimmed.find((t) => /^\d{1,2} [A-Za-z]{3} \d{2} \d{1,2}:\d{2} [AP]M$/.test(t)) ?? // LINE BK EN
    trimmed.find((t) => BARE_DATE.test(t))?.replace(/\s+/g, " "); // LINE BK TH
  if (txDate) tx.txDate = txDate;

  return tx;
}
