import test from "node:test";
import assert from "node:assert/strict";
import { parseKycText } from "./ocr.mjs";

test("extracts a Zambian NRC number and labeled identity fields without retaining OCR text", () => {
  const result = parseKycText(
    "REPUBLIC OF ZAMBIA\nFULL NAME: PATIENCE MWAPE\nNRC NUMBER: 123456/78/1\nDATE OF BIRTH: 12/03/1989\nNATIONALITY: Zambian",
    "NRC",
    93,
  );
  assert.equal(result.fields.full_name, "PATIENCE MWAPE");
  assert.equal(result.fields.nrc_number, "123456/78/1");
  assert.equal(result.status, "extracted");
  assert.equal(Object.hasOwn(result, "raw_text"), false);
});

test("extracts payslip fields and normalizes the pay period", () => {
  const result = parseKycText(
    "EMPLOYEE NAME: CHANDA CHILUBA\nEMPLOYEE NUMBER: 008712\nEMPLOYER: MINISTRY OF EDUCATION\nPAY PERIOD: December 2026\nGROSS PAY: K 24,000.00\nTOTAL DEDUCTIONS: K 7,000.00\nNET PAY: K 17,000.00",
    "PAYSLIP",
    91,
  );
  assert.equal(result.fields.employee_number, "008712");
  assert.equal(result.fields.pay_period, "2026-12-01");
  assert.equal(result.fields.gross_pay, 24000);
  assert.equal(result.fields.net_pay, 17000);
  assert.equal(result.status, "extracted");
});

test("native PDF text stays review-required when there is no OCR confidence", () => {
  const result = parseKycText(
    "EMPLOYEE NAME: CHANDA CHILUBA\nEMPLOYEE NUMBER: 008712\nPAY PERIOD: December 2026\nNET PAY: K 17,000.00",
    "PAYSLIP",
    0,
  );
  assert.equal(result.status, "review_required");
  assert.ok(result.issues.includes("LOW_OCR_CONFIDENCE"));
});

test("bank statement output masks the account number to its last four digits", () => {
  const result = parseKycText(
    "ACCOUNT NAME: PATIENCE MWAPE\nBANK NAME: ZANACO\nACCOUNT NUMBER: 1234567890\nCLOSING BALANCE: K 12,500.00",
    "BANK_STATEMENT",
    88,
  );
  assert.equal(result.fields.account_number_last4, "7890");
  assert.equal(result.fields.closing_balance, 12500);
  assert.equal(result.status, "extracted");
});


test("extracts OCR words when field labels are on the same line without punctuation", () => {
  const result = parseKycText(
    "FULL NAME PATIENCE MWAPE\nNRC NUMBER 123456/78/1\nNATIONALITY ZAMBIAN",
    "NRC",
    89,
  );
  assert.equal(result.fields.full_name, "PATIENCE MWAPE");
  assert.equal(result.fields.nrc_number, "123456/78/1");
  assert.equal(result.status, "extracted");
});

test("extracts an encrypted native-text payslip PDF using the employee number password", async () => {
  const { extractKycDocument } = await import("./ocr.mjs");
  const calls = [];
  const fakeExec = async (command, args) => {
    calls.push({ command, args });
    if (command === "pdfinfo") return { stdout: "Pages: 1\n" };
    if (command === "pdftotext") {
      return {
        stdout: "EMPLOYEE NUMBER 008712\nPAY PERIOD December 2026\nNET PAY K 17,000.00",
      };
    }
    throw Error("unexpected command");
  };
  const result = await extractKycDocument(
    Buffer.from("%PDF-synthetic"),
    {
      name: "synthetic-payslip.pdf",
      metadata: {
        document_type: "PAYSLIP",
        expected_employee_number: "008712",
        page_count: 1,
      },
    },
    { exec: fakeExec },
  );
  assert.ok(calls.some((call) =>
    call.command === "pdfinfo" &&
    call.args[0] === "-upw" &&
    call.args[1] === "008712"
  ));
  assert.ok(calls.some((call) =>
    call.command === "pdftotext" &&
    call.args[0] === "-upw" &&
    call.args[1] === "008712"
  ));
  assert.equal(result.fields.employee_number, "008712");
  assert.equal(result.fields.pay_period, "2026-12-01");
  assert.equal(result.pages_processed, 1);
  assert.equal(result.status, "extracted");
  assert.equal(result.confidence, 100);
  assert.ok(!result.issues.includes("LOW_OCR_CONFIDENCE"));
});

test("preserves Tesseract line groups so extracted labels remain addressable", async () => {
  const { extractKycDocument } = await import("./ocr.mjs");
  const header = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n";
  const rows = [
    ["5","1","1","1","1","1","0","0","10","10","95","FULL"],
    ["5","1","1","1","1","2","11","0","10","10","95","NAME"],
    ["5","1","1","1","1","3","22","0","10","10","95","PATIENCE"],
    ["5","1","1","1","1","4","33","0","10","10","95","MWAPE"],
    ["5","1","1","1","2","1","0","12","10","10","93","NRC"],
    ["5","1","1","1","2","2","11","12","10","10","93","NUMBER"],
    ["5","1","1","1","2","3","22","12","10","10","93","123456/78/1"],
  ].map((row) => row.join("\t")).join("\n");
  const result = await extractKycDocument(
    Buffer.from([0x89,0x50,0x4e,0x47]),
    {
      name: "synthetic-nrc.png",
      metadata: { document_type: "NRC" },
    },
    { exec: async () => ({ stdout: header + rows }) },
  );
  assert.equal(result.fields.full_name, "PATIENCE MWAPE");
  assert.equal(result.fields.nrc_number, "123456/78/1");
  assert.equal(result.status, "extracted");
});
