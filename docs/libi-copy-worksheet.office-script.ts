/**
 * Office Script: LIBI worksheet copy
 *
 * Purpose: preserve full Excel formatting when creating monthly LIBI worksheets.
 * The Graph workbook worksheet-copy segment is not available on this tenant/path,
 * so the backend falls back to this script via a Power Automate HTTP trigger.
 *
 * Behavior for a newly copied sheet:
 * - Copies the source worksheet, moves the copy to the rightmost tab, and makes it visible.
 * - Clears user-input cells: SOA and per-row UT/OT/ND input cells (undertime, reg OT,
 *   restd OT, ROT ND) that are not formulas. Billing period is left as copied; backend
 *   generation sets the role-specific billing period cell.
 * - If the target sheet already exists, it is returned unchanged (no data wipe).
 *
 * Power Automate flow:
 * 1. Trigger: "When an HTTP request is received"
 *    - Who can trigger the flow: set to "Anyone". This gives the trigger URL a
 *      `sig=` SAS token the backend can call directly. If left at "Any user in
 *      my tenant" / "Specific users in my tenant", Power Automate returns 401
 *      DirectApiAuthorizationRequired ("OAuth authorization scheme is required").
 *    - Request body JSON schema:
 *      {
 *        "type":"object",
 *        "properties":{
 *          "siteId":{"type":"string"},
 *          "fileId":{"type":"string"},
 *          "sourceSheetName":{"type":"string"},
 *          "newSheetName":{"type":"string"}
 *        },
 *        "required":["fileId","sourceSheetName","newSheetName"]
 *      }
 * 2. Action: Excel Online (Business) -> "Run script"
 *    Location: SharePoint site/library containing this script
 *    Workbook: select by file id / dynamic content from trigger
 *    Script: this script
 *    Inputs: sourceSheetName, newSheetName
 * 3. Response: return the script result (status 200, body = Run script result)
 *
 * Backend env: LIBI_COPY_WORKSHEET_WEBHOOK_URL=<HTTP trigger URL>
 * Treat the URL as a secret: it contains the SAS signature when "Anyone" is used.
 */

interface LibiRole {
  key: "office" | "driver";
  headerRow: number;
  soaAddress: string;
}

interface LibiField {
  key: string;
  headerIncludes: string[];
}

const LIBI_ROLES: LibiRole[] = [
  { key: "office", headerRow: 7, soaAddress: "AC6" },
  { key: "driver", headerRow: 8, soaAddress: "Y7" },
];

const LIBI_INPUT_FIELDS: LibiField[] = [
  { key: "undertime", headerIncludes: ["utime", "ut/leave"] },
  { key: "regOt", headerIncludes: ["reg ot (125%)", "reg ot"] },
  { key: "restdOt", headerIncludes: ["restd ot (130%)", "restd ot"] },
  { key: "rotNd", headerIncludes: ["rot nd @12.5%", "rot nd"] },
];

function libiRoleForSheetName(name: string): LibiRole | null {
  const normalized = name.trim().toLowerCase().replace(/\s+/g, " ");
  if (normalized.includes("office staff")) return LIBI_ROLES[0];
  if (normalized.endsWith("driver") || normalized.includes(" driver")) return LIBI_ROLES[1];
  return null;
}

function libiNormalizeHeader(value: string | number | boolean | null | undefined): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

function libiDetectFieldKey(header: string | number | boolean | null | undefined): string | null {
  const h = libiNormalizeHeader(header);
  for (const field of LIBI_INPUT_FIELDS) {
    if (field.headerIncludes.some(token => h.includes(token))) return field.key;
  }
  return null;
}

function libiClearUserInputs(sheet: ExcelScript.Worksheet, role: LibiRole): void {
  sheet.getRange(role.soaAddress).setValue(null);

  const used = sheet.getUsedRange();
  if (!used) return;

  const formulas = used.getFormulas();
  const values = used.getValues();
  const rowIndex = used.getRowIndex();
  const headerRowIdx = role.headerRow - 1 - rowIndex;
  if (headerRowIdx < 0 || headerRowIdx >= formulas.length) return;

  const headerRow = formulas[headerRowIdx] || [];
  const headerValues = values[headerRowIdx] || [];
  const fieldColumns: number[] = [];
  for (let c = 0; c < Math.max(headerRow.length, headerValues.length); c++) {
    const key = libiDetectFieldKey(headerRow[c] ?? headerValues[c]);
    if (key && fieldColumns.indexOf(c) === -1) fieldColumns.push(c);
  }
  if (fieldColumns.length === 0) return;

  // LIBI 4-row block: rows 1/3 are formatted/formula rows; rows 2/4 are user-input rows.
  // Clear only non-formula cells in managed input columns so row 2/4 start blank on generation.
  for (let r = headerRowIdx + 1; r < formulas.length; r++) {
    const rowFormulas = formulas[r] || [];
    for (let i = 0; i < fieldColumns.length; i++) {
      const col = fieldColumns[i];
      const formula = rowFormulas[col];
      if (typeof formula === "string" && formula.startsWith("=")) continue;
      used.getCell(r, col).setValue(null);
    }
  }
}

function main(
  workbook: ExcelScript.Workbook,
  sourceSheetName: string,
  newSheetName: string,
): { name: string; position: number; visibility: ExcelScript.SheetVisibility } {
  const source = workbook.getWorksheet(sourceSheetName);
  if (!source) {
    throw new Error(`Source worksheet "${sourceSheetName}" not found`);
  }

  const existing = workbook.getWorksheet(newSheetName);
  if (existing) {
    return {
      name: existing.getName(),
      position: existing.getPosition(),
      visibility: existing.getVisibility(),
    };
  }

  const copied = source.copy(ExcelScript.WorksheetPositionType.after, source);
  copied.setName(newSheetName);
  copied.setVisibility(ExcelScript.SheetVisibility.visible);
  copied.setPosition(workbook.getWorksheets().length - 1);

  const role = libiRoleForSheetName(newSheetName);
  if (role) {
    libiClearUserInputs(copied, role);
  }

  return {
    name: copied.getName(),
    position: copied.getPosition(),
    visibility: copied.getVisibility(),
  };
}
