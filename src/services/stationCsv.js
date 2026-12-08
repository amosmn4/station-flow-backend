"use strict";

function parseCsv(csv, allowed) {
  if (typeof csv !== "string" || !csv.trim() || csv.length > 500000) {
    throw Object.assign(new Error("Provide a CSV file of up to 500 KB."), { status: 422 });
  }
  const rows = [];
  let row = [], cell = "", quoted = false, closed = false;
  const input = csv.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  function finishCell() { row.push(cell.trim()); cell = ""; closed = false; }
  function finishRow() { finishCell(); if (row.some(Boolean)) rows.push(row); row = []; }
  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (quoted) {
      if (char === '"' && input[index + 1] === '"') { cell += '"'; index++; }
      else if (char === '"') { quoted = false; closed = true; }
      else cell += char;
    } else if (char === ',') finishCell();
    else if (char === "\n") finishRow();
    else if (char === '"' && !cell.length && !closed) quoted = true;
    else if (char === '"' || (closed && !/\s/.test(char))) throw Object.assign(new Error("Invalid CSV quotation."), { status: 422 });
    else cell += char;
  }
  if (quoted) throw Object.assign(new Error("The CSV contains an unclosed quotation."), { status: 422 });
  finishRow();
  const headers = rows.shift() ?? [];
  if (!rows.length || rows.length > 100 || new Set(headers).size !== headers.length ||
      headers.some(header => !allowed.includes(header))) {
    throw Object.assign(new Error("Use the CSV template headings and include 1 to 100 records."), { status: 422 });
  }
  return rows.map((values, index) => {
    if (values.length !== headers.length) throw Object.assign(new Error(`CSV record ${index + 1} has an incorrect number of columns.`), { status: 422 });
    return Object.fromEntries(headers.map((header, column) => [header, values[column]]));
  });
}
module.exports = { parseCsv };
