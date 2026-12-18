#!/usr/bin/env python3
"""Document worker for Murad WhatsApp AI (2026-12-16).

stdin JSON job -> stdout JSON result.
Jobs:
  excel_fill {excelPath, entries:[{code, qty}], outPath}
      Match item rows by last-5-digit code, fill Physical Stock column,
      unmatched entries -> red-marked new sheet "Mileni (Check)".
  docx_edit {path, instruction, outPath, newText}
      Replace document body with edited text (formatting simplified).
  make_docx {text, outPath}
  make_pdf  {text, outPath}  (simple text PDF, Latin script)
No macros/code from files are ever executed. Size/row caps enforced.
"""
import json
import re
import sys

MAX_ROWS = 20000
MAX_ENTRIES = 2000


def digits(s):
    if isinstance(s, float) and s.is_integer():
        s = int(s)
    return re.sub(r"\D", "", str(s if s is not None else ""))


def excel_inspect(job):
    """AI mapping-er jonno header+sample dao (puro file na)."""
    from openpyxl import load_workbook
    wb = load_workbook(job["excelPath"], data_only=True, read_only=True)
    ws = wb.active
    rows = []
    for r in range(1, min(16, ws.max_row) + 1):
        rows.append([None if ws.cell(r, c).value is None else str(ws.cell(r, c).value)[:60]
                     for c in range(1, min(30, ws.max_column) + 1)])
    return {"ok": True, "sheet": ws.title, "maxRow": ws.max_row,
            "maxCol": ws.max_column, "rows": rows}


def excel_fill(job):
    from openpyxl import load_workbook
    from openpyxl.styles import PatternFill, Font

    entries = job.get("entries") or []
    if len(entries) > MAX_ENTRIES:
        return {"error": "entry khub beshi"}
    wb = load_workbook(job["excelPath"])  # data_only False: formula thakbe
    ws = wb.active
    if ws.max_row > MAX_ROWS:
        return {"error": "excel khub boro (row beshi)"}

    # Header row khujo: PHY/physical column + ITEM code column.
    # Sotorko: "Organization Code" item code na; "PHY QTY"-o physical column.
    phys_col = None
    code_col = None
    header_row = 1
    best = (-1, -1)
    for r in range(1, min(15, ws.max_row) + 1):
        for c in range(1, min(30, ws.max_column) + 1):
            v = re.sub(r"[^a-z]+", " ", str(ws.cell(r, c).value or "").lower()).strip()
            phys_score = 3 if v in ("phy qty", "phy quantity", "physical stock", "physical qty") else 2 if ("physical" in v or v.startswith("phy ")) else -1
            if phys_score > best[0]:
                phys_col, header_row, best = c, r, (phys_score, best[1])
            if "organization" in v or "organisation" in v or v.startswith("org "):
                continue
            code_score = 3 if v in ("item code", "itemcode", "code") else 2 if ("item" in v and "code" in v) else 1 if v.endswith(" code") else -1
            if code_score > best[1]:
                code_col, best = c, (best[0], code_score)
    if best[0] < 0:
        phys_col = None
    if best[1] < 0:
        code_col = None
    # AI mapping (Gemini nije header/sample pore siddhanto niyeche) thakle setai
    # age — rule shudhu fallback. Mapping sanity check kore neya hoy.
    mapping_source = "rule-fallback"
    m = job.get("mapping") or {}
    try:
        mc, mp, mh = int(m.get("codeCol") or 0), int(m.get("qtyCol") or 0), int(m.get("headerRow") or 0)
        if 1 <= mc <= ws.max_column and 1 <= mp <= ws.max_column + 1 and mc != mp and 1 <= mh <= 15:
            code_col, phys_col, header_row = mc, mp, mh
            mapping_source = "ai"
    except Exception:
        pass
    if phys_col is None:
        # Physical column na thakle seshe notun column baniye dao
        phys_col = ws.max_column + 1
        ws.cell(header_row, phys_col, "Physical Stock")
    if code_col is None:
        code_col = 1

    # Row index: last-5-digit -> [rows]; puro code-o index
    index = {}
    for r in range(header_row + 1, ws.max_row + 1):
        # code column chara onno cell-eo code thakte pare — prothome code col
        d = digits(ws.cell(r, code_col).value)
        if len(d) >= 5:
            index.setdefault(d[-5:], []).append(r)
            index.setdefault(d, []).append(r)

    red = PatternFill("solid", fgColor="FFC7CE")
    green = PatternFill("solid", fgColor="C6EFCE")
    filled, unmatched, ambiguous = [], [], []
    for e in entries:
        code = digits(e.get("code"))
        qty = e.get("qty")
        if not code or qty is None:
            unmatched.append({"code": str(e.get("code")), "qty": qty, "karon": "code/qty pora jayni"})
            continue
        # Leading zero hariye gele (676) sesh-5 hisebe 00676 dhoro;
        # puro code age, tarpor sesh-5.
        rows = index.get(code) or index.get(code.zfill(5)[-5:]) or []
        rows = sorted(set(rows))
        if not rows:
            unmatched.append({"code": code, "qty": qty, "karon": "excel-e ei code nai"})
        elif len(rows) > 1:
            ambiguous.append({"code": code, "qty": qty, "rows": rows})
            for r in rows:  # sondeho: lal mark, qty bosano hobe na
                ws.cell(r, phys_col).fill = red
        else:
            cell = ws.cell(rows[0], phys_col)
            try:
                cell.value = float(qty) if float(qty) != int(float(qty)) else int(float(qty))
            except Exception:
                cell.value = qty
            cell.fill = green
            filled.append({"code": code, "qty": qty, "row": rows[0]})

    if unmatched or ambiguous:
        name = "Mileni (Check)"
        if name in wb.sheetnames:
            del wb[name]
        sh = wb.create_sheet(name)
        sh.append(["Code (last 5 digit)", "Physical Qty (chhobi theke)", "Karon"])
        for u in unmatched:
            sh.append([u["code"], u["qty"], u["karon"]])
        for a in ambiguous:
            sh.append([a["code"], a["qty"], f"ekadhik row mileche: {a['rows']} — nije check koro"])
        for row in sh.iter_rows(min_row=2, max_row=sh.max_row, max_col=3):
            for cell in row:
                cell.fill = red
        for cell in sh[1]:
            cell.font = Font(bold=True)
        sh.column_dimensions["A"].width = 24
        sh.column_dimensions["B"].width = 28
        sh.column_dimensions["C"].width = 50

    wb.save(job["outPath"])
    # Verify: saved file abar khule bosano qty sotti ache kina dekho
    verified = 0
    try:
        wb2 = load_workbook(job["outPath"], data_only=True)
        ws2 = wb2.active
        for f in filled:
            v = ws2.cell(f["row"], phys_col).value
            if v is not None and abs(float(v) - float(f["qty"])) < 1e-9:
                verified += 1
    except Exception:
        verified = -1
    return {"ok": True, "filled": len(filled), "verified": verified,
            "mappingSource": mapping_source, "headerRow": header_row,
            "unmatched": unmatched,
            "ambiguous": ambiguous, "physCol": phys_col, "codeCol": code_col,
            "filledList": filled[:50]}


def make_docx(job):
    from docx import Document
    doc = Document()
    for para in str(job.get("text", "")).split("\n"):
        doc.add_paragraph(para)
    doc.save(job["outPath"])
    return {"ok": True}


def docx_text(job):
    from docx import Document
    doc = Document(job["path"])
    text = "\n".join(p.text for p in doc.paragraphs)
    tables = []
    for t in doc.tables:
        for row in t.rows:
            tables.append(" | ".join(c.text for c in row.cells))
    return {"ok": True, "text": (text + ("\n" + "\n".join(tables) if tables else ""))[:30000]}


def make_pdf(job):
    # Halka text PDF (Latin). Bangla font nai bole Bangla PDF DOCX hisebe jabe.
    text = str(job.get("text", ""))
    lines = []
    for para in text.split("\n"):
        while len(para) > 95:
            lines.append(para[:95]); para = para[95:]
        lines.append(para)
    def esc(s):
        return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    pages = [lines[i:i + 45] for i in range(0, max(len(lines), 1), 45)]
    objs = []
    content_ids = []
    # 1 catalog, 2 pages, 3 font, then page/content pairs
    next_id = 4
    page_ids = []
    for page in pages:
        stream = "BT /F1 11 Tf 50 800 Td 14 TL " + " ".join(
            f"({esc(l.encode('latin-1','replace').decode('latin-1'))}) Tj T*" for l in page) + " ET"
        content_ids.append(next_id + 1)
        page_ids.append(next_id)
        objs.append((next_id, f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
                              f"/Contents {next_id+1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>"))
        objs.append((next_id + 1, f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream"))
        next_id += 2
    kids = " ".join(f"{i} 0 R" for i in page_ids)
    all_objs = [(1, "<< /Type /Catalog /Pages 2 0 R >>"),
                (2, f"<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>"),
                (3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")] + objs
    out = b"%PDF-1.4\n"
    offsets = {}
    for oid, body in sorted(all_objs):
        offsets[oid] = len(out)
        out += f"{oid} 0 obj\n{body}\nendobj\n".encode("latin-1", "replace")
    xref = len(out)
    n = max(offsets) + 1
    out += f"xref\n0 {n}\n0000000000 65535 f \n".encode()
    for i in range(1, n):
        out += f"{offsets.get(i,0):010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {n} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF".encode()
    with open(job["outPath"], "wb") as f:
        f.write(out)
    return {"ok": True}


def main():
    try:
        job = json.load(sys.stdin)
    except Exception:
        print(json.dumps({"error": "JSON lagbe"})); return 1
    fn = {"excel_fill": excel_fill, "excel_inspect": excel_inspect, "make_docx": make_docx,
          "docx_text": docx_text, "make_pdf": make_pdf}.get(job.get("job"))
    if not fn:
        print(json.dumps({"error": "unknown job"})); return 1
    try:
        print(json.dumps(fn(job), ensure_ascii=False))
        return 0
    except Exception as e:
        print(json.dumps({"error": f"{type(e).__name__}: {e}"[:300]}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
