import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readdir, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = promisify(execFile);
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_PDF_PAGES = 20;
const cleanValue = (value) => {
  const result = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return result ? result.slice(0, 240) : null;
};
const normalizeLabel = (value) =>
  String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const labeled = (text, labels) => {
  const accepted = labels.map(normalizeLabel).sort((a, b) => b.length - a.length);
  for (const line of String(text).split(/\r?\n/).slice(0, 500)) {
    const delimited =
      line.match(/^\s*(.{2,80}?)\s*[:#-]\s*(.{2,160})\s*$/) ??
      line.match(/^\s*(.{2,80}?)\s{2,}(.{2,160})\s*$/);
    if (delimited && accepted.includes(normalizeLabel(delimited[1]))) {
      return cleanValue(delimited[2]);
    }
    for (const label of accepted) {
      const escaped = label.split(" ").join("\\s+");
      const match = line.match(new RegExp("^\\s*" + escaped + "\\s*[:#-]?\\s+(.{2,160})\\s*$", "i"));
      if (match) return cleanValue(match[1]);
    }
  }
  return null;
};
const dateParts = (raw) => {
  const value = String(raw ?? "").trim();
  const match = value.match(/\b(20\d{2})[-/](0?[1-9]|1[0-2])(?:[-/]\d{1,2})?\b/);
  if (match) return `${match[1]}-${match[2].padStart(2, "0")}-01`;
  const monthMatch = value.match(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(20\d{2})\b/i);
  if (!monthMatch) return null;
  const months = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
  const index = months.findIndex((month) => monthMatch[1].toLowerCase().startsWith(month));
  return index < 0 ? null : `${monthMatch[2]}-${String(index + 1).padStart(2, "0")}-01`;
};
const money = (value) => {
  if (!value) return null;
  const match = String(value).replace(/,/g, "").match(/(?:ZMW|ZMK|K)?\s*(-?\d+(?:\.\d{1,2})?)/i);
  return match ? Number(match[1]) : null;
};
function hasField(value) {
  return value !== null && value !== undefined && value !== "";
}

export function parseKycText(input, documentType, confidence = 0) {
  const text = String(input ?? "").slice(0, 500_000);
  const nrcMatch = text.match(/\b(\d{6}\s*\/\s*\d{2}\s*\/\s*\d{1,2})\b/);
  const nrcNumber = nrcMatch ? nrcMatch[1].replace(/\s/g, "") : null;
  const fullName = labeled(text, ["full name", "name", "names", "employee name", "account holder", "customer name", "staff name"]);
  const employeeNumber = labeled(text, ["employee no", "employee number", "employee id", "staff no", "staff number", "staff id", "payroll no", "payroll number", "emp no", "emp id"]);
  const employer = labeled(text, ["employer", "ministry", "department", "institution", "organisation", "organization"]);
  const dob = labeled(text, ["date of birth", "dob", "d o b"]);
  const expiry = labeled(text, ["date of expiry", "expiry", "expires", "valid until"]);
  const gender = (text.match(/(?:sex|gender)\s*[:\s]+(male|female|m|f)\b/i)?.[1] ?? "").toLowerCase();
  const nationality = text.match(/(?:nationality|citizenship)\s*[:\s]+([A-Za-z ]{3,40})/i)?.[1] ??
    (/REPUBLIC\s+OF\s+ZAMBIA/i.test(text) ? "Zambian" : null);
  const payPeriodRaw = labeled(text, ["pay period", "period ending", "month of", "salary month"]) ??
    text.match(/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+20\d{2}\b/i)?.[0] ??
    text.match(/\b20\d{2}[-/]\d{1,2}\b/)?.[0] ?? null;
  const payPeriod = dateParts(payPeriodRaw);
  const grossPay = money(labeled(text, ["gross pay", "gross salary", "gross earnings", "total earnings"]));
  const totalDeductions = money(labeled(text, ["total deductions", "deductions"]));
  const netPay = money(labeled(text, ["net pay", "net salary", "take home pay"]));
  const accountNumber = labeled(text, ["account no", "account number"]);
  const accountName = labeled(text, ["account name", "account holder", "customer name"]);
  const bankName = labeled(text, ["bank name", "bank branch"]) ??
    (/(zanaco|zambia national commercial bank)/i.test(text) ? "Zanaco" : null);
  const closingBalance = money(labeled(text, ["closing balance", "balance brought forward", "available balance"]));
  const statementDate = labeled(text, ["statement period", "period from", "statement date"]);

  let fields;
  let required = [];
  switch (documentType) {
    case "NRC":
      fields = {
        full_name: fullName,
        nrc_number: nrcNumber,
        date_of_birth: dob,
        expiry_date: expiry,
        gender: gender ? gender === "m" || gender === "male" ? "Male" : "Female" : null,
        nationality: cleanValue(nationality),
      };
      required = ["full_name", "nrc_number"];
      break;
    case "PAYSLIP":
      fields = {
        full_name: fullName,
        employee_number: employeeNumber,
        employer,
        pay_period: payPeriod,
        gross_pay: grossPay,
        total_deductions: totalDeductions,
        net_pay: netPay,
      };
      required = ["employee_number", "pay_period", "net_pay"];
      break;
    case "INTRODUCTORY_LETTER":
      fields = { full_name: fullName, employee_number: employeeNumber, employer, date_of_issue: dob };
      required = ["full_name"];
      break;
    case "BANK_STATEMENT":
      fields = {
        account_holder: accountName ?? fullName,
        bank_name: bankName,
        account_number_last4: accountNumber ? accountNumber.replace(/\D/g, "").slice(-4) || null : null,
        statement_period: statementDate,
        closing_balance: closingBalance,
      };
      required = ["account_holder", "bank_name"];
      break;
    default:
      fields = {};
      required = [];
  }
  const missing = required.filter((key) => !hasField(fields[key]));
  const issues = [];
  if (missing.length) issues.push("MISSING_FIELDS:" + missing.join(","));
  if (!Number.isFinite(confidence) || confidence < 70) issues.push("LOW_OCR_CONFIDENCE");
  if (documentType === "PAYSLIP" && fields.pay_period && !/^20\d{2}-(0[1-9]|1[0-2])-01$/.test(fields.pay_period)) {
    issues.push("INVALID_PAY_PERIOD");
  }
  return {
    fields,
    confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(100, confidence)) : 0,
    status: missing.length === 0 && confidence >= 70 ? "extracted" : "review_required",
    issues,
  };
}

function parseTesseractTsv(tsv) {
  const lines = String(tsv).split(/\r?\n/).slice(1);
  const words = [];
  const grouped = new Map();
  for (const line of lines) {
    const columns = line.split("\t");
    if (columns.length < 12 || columns[0] !== "5") continue;
    const confidence = Number(columns[10]);
    const word = cleanValue(columns.slice(11).join("\t"));
    if (!word || !Number.isFinite(confidence) || confidence < 0) continue;
    words.push({ word, confidence });
    const key = columns.slice(1, 5).join(":");
    const current = grouped.get(key) ?? [];
    current.push(word);
    grouped.set(key, current);
  }
  return {
    text: [...grouped.values()].map((parts) => parts.join(" ")).join("\n"),
    confidence: words.length
      ? words.reduce((sum, item) => sum + item.confidence, 0) / words.length
      : 0,
  };
}

export async function extractKycDocument(bytes, item, { exec = run } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > MAX_BYTES) {
    throw Error("INVALID_OCR_SOURCE_SIZE");
  }
  const name = String(item?.name ?? "");
  const extension = name.toLowerCase().split(".").pop();
  if (!["pdf", "png", "jpg", "jpeg"].includes(extension)) {
    return { fields: {}, confidence: 0, status: "unsupported", issues: ["UNSUPPORTED_DOCUMENT_FORMAT"], engine: "none" };
  }
  const directory = await mkdtemp(join(tmpdir(), "riverbanc-kyc-ocr-"));
  await chmod(directory, 0o700);
  try {
    const file = join(directory, `document.${extension}`);
    await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
    let text = "";
    let confidence = 0;
    let engine = "pdftotext";
    let pagesProcessed = 1;
    const employeePassword = String(item.metadata?.expected_employee_number ?? "").trim();
    const passwordArgs = employeePassword ? ["-upw", employeePassword] : [];
    if (extension === "pdf") {
      const { stdout: info } = await exec("pdfinfo", [...passwordArgs, file], { timeout: 30000, maxBuffer: 65536 });
      const pageCount = Number(info.match(/^Pages:\s+(\d+)/mi)?.[1] ?? 0);
      pagesProcessed = Math.min(pageCount, MAX_PDF_PAGES);
      if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > 200) {
        return { fields: {}, confidence: 0, status: "review_required", issues: ["PDF_PAGE_COUNT_INVALID"], engine: "pdfinfo" };
      }
      const { stdout: nativeText } = await exec("pdftotext", [...passwordArgs, "-f", "1", "-l", String(Math.min(pageCount, MAX_PDF_PAGES)), "-layout", file, "-"], { timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
      text = nativeText.trim();
      if (text.length < 40) {
        engine = "tesseract";
        const prefix = join(directory, "page");
        await exec("pdftoppm", [...passwordArgs, "-f", "1", "-l", String(Math.min(pageCount, MAX_PDF_PAGES)), "-r", "150", "-png", file, prefix], {
          timeout: 120000,
          maxBuffer: 65536,
        });
        const imageFiles = (await readdir(directory)).filter((entry) => /^page-\d+\.png$/.test(entry)).sort();
        const extracted = [];
        const scores = [];
        for (const imageFile of imageFiles) {
          const { stdout } = await exec("tesseract", [join(directory, imageFile), "stdout", "-l", "eng", "--psm", "6", "tsv"], {
            timeout: 120000,
            maxBuffer: 4 * 1024 * 1024,
          });
          const result = parseTesseractTsv(stdout);
          if (result.text) extracted.push(result.text);
          if (result.confidence > 0) scores.push(result.confidence);
        }
        text = extracted.join("\n");
        confidence = scores.length ? scores.reduce((sum, value) => sum + value, 0) / scores.length : 0;
      } else {
        // Native PDF text is decoded directly rather than guessed by OCR.
        // OCR confidence is therefore not applicable; the parser still enforces
        // required fields, and worker identity checks still force uncertainty to review.
        confidence = 100;
      }
    } else {
      engine = "tesseract";
      const { stdout } = await exec("tesseract", [file, "stdout", "-l", "eng", "--psm", "6", "tsv"], {
        timeout: 90000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const result = parseTesseractTsv(stdout);
      text = result.text;
      confidence = result.confidence;
    }
    const parsed = parseKycText(text, item.metadata?.document_type, confidence);
    const issues = [...parsed.issues];
    if (extension === "pdf" && text.length < 40) issues.push("PDF_TEXT_UNREADABLE");
    return {
      ...parsed,
      issues: [...new Set(issues)],
      engine,
      pages_processed: pagesProcessed,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
