#!/usr/bin/env python3
"""
Qling 9.0 Track B — Structure-Aware Document Intelligence Engine
Supports:
  - parse <file>
  - edit-docx <spec.json>
  - validate-export <file> [meta.json]
"""

import base64
import contextlib
import hashlib
import io
import json
import os
import re
import shutil
import sys
import zipfile
from pathlib import Path


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_pdf(file_path: str) -> dict:
    import pymupdf

    doc = pymupdf.open(file_path)
    nodes = []
    node_idx = 0
    current_sections = []
    scanned_pages = []
    total_images = 0
    total_tables = 0
    total_chars = 0

    for page_num in range(len(doc)):
        page = doc[page_num]
        pno = page_num + 1
        images = page.get_images(full=True)
        total_images += len(images)

        # Detect tables via PyMuPDF find_tables when available (silence library stdout notices)
        page_tables = []
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                tf = page.find_tables()
            if tf and getattr(tf, "tables", None):
                page_tables = tf.tables
        except Exception:
            page_tables = []

        blocks = page.get_text("dict").get("blocks", [])
        page_text_chars = 0
        for b in blocks:
            btype = b.get("type", 0)
            bbox = b.get("bbox")
            if btype == 1:
                node_idx += 1
                nodes.append({
                    "nodeId": f"n_{node_idx}",
                    "type": "figure",
                    "sourceFile": file_path,
                    "page": pno,
                    "sectionPath": list(current_sections),
                    "text": f"[Image on page {pno}]",
                    "style": {},
                    "bbox": list(bbox) if bbox else None,
                    "offset": node_idx,
                    "confidence": 0.95,
                })
                continue

            lines = b.get("lines", [])
            text_parts = []
            max_font = 0.0
            is_bold = False
            for ln in lines:
                spans = ln.get("spans", [])
                line_str = "".join(s.get("text", "") for s in spans)
                if line_str.strip():
                    text_parts.append(line_str.strip())
                for s in spans:
                    sz = float(s.get("size", 0.0))
                    if sz > max_font:
                        max_font = sz
                    if "bold" in str(s.get("font", "")).lower() or (int(s.get("flags", 0)) & 16):
                        is_bold = True

            full_text = "\n".join(text_parts).strip()
            if not full_text:
                continue
            page_text_chars += len(full_text)
            total_chars += len(full_text)

            # Heuristic heading detection (font size or explicit chapter/section numbering)
            is_heading = (
                (max_font >= 14.0 and len(full_text) <= 140)
                or (
                    len(full_text) <= 100
                    and bool(re.match(r"^(?:第[一二三四五六七八九十\d]+[章节部篇]|Chapter\s+\d+|\d+(?:\.\d+){0,2}\s+\S+)", full_text))
                    and (is_bold or max_font >= 12.5)
                )
            )

            node_idx += 1
            if is_heading:
                level = 1 if max_font >= 16.0 or re.match(r"^(?:第[一二三四五六七八九十\d]+章|Chapter\s+\d+)", full_text) else 2
                if level == 1:
                    current_sections = [full_text]
                else:
                    current_sections = (current_sections[:1] if current_sections else []) + [full_text]
                nodes.append({
                    "nodeId": f"n_{node_idx}",
                    "type": "heading",
                    "sourceFile": file_path,
                    "page": pno,
                    "sectionPath": list(current_sections),
                    "text": full_text,
                    "style": {"fontSize": round(max_font, 1), "bold": is_bold, "level": level},
                    "bbox": list(bbox) if bbox else None,
                    "offset": node_idx,
                    "confidence": 0.9,
                })
            else:
                nodes.append({
                    "nodeId": f"n_{node_idx}",
                    "type": "paragraph",
                    "sourceFile": file_path,
                    "page": pno,
                    "sectionPath": list(current_sections),
                    "text": full_text,
                    "style": {"fontSize": round(max_font, 1), "bold": is_bold},
                    "bbox": list(bbox) if bbox else None,
                    "offset": node_idx,
                    "confidence": 0.95,
                })

        for tb in page_tables:
            total_tables += 1
            node_idx += 1
            try:
                rows = tb.extract() or []
            except Exception:
                rows = []
            flat_rows = [" | ".join(str(c or "").strip() for c in r) for r in rows]
            nodes.append({
                "nodeId": f"n_{node_idx}",
                "type": "table",
                "sourceFile": file_path,
                "page": pno,
                "sectionPath": list(current_sections),
                "text": "\n".join(flat_rows),
                "style": {"rows": len(rows), "cols": max((len(r) for r in rows), default=0)},
                "bbox": list(tb.bbox) if getattr(tb, "bbox", None) else None,
                "offset": node_idx,
                "confidence": 0.9,
            })

        if page_text_chars < 20 and len(images) > 0:
            scanned_pages.append(pno)

        node_idx += 1
        nodes.append({
            "nodeId": f"n_{node_idx}",
            "type": "page_break",
            "sourceFile": file_path,
            "page": pno,
            "sectionPath": list(current_sections),
            "text": f"--- Page {pno} ---",
            "style": {},
            "bbox": None,
            "offset": node_idx,
            "confidence": 1.0,
        })

    page_count = len(doc)
    doc.close()

    if page_count > 0 and len(scanned_pages) == page_count:
        doc_kind = "scanned_pdf"
    elif len(scanned_pages) > 0:
        doc_kind = "hybrid_pdf"
    elif total_tables >= max(3, page_count // 3):
        doc_kind = "table_heavy"
    else:
        doc_kind = "text_pdf"

    warnings = []
    if scanned_pages:
        warnings.append(f"Detected {len(scanned_pages)} low-text/scanned page(s): {scanned_pages[:20]}; OCR required for full fidelity.")

    return {
        "format": "pdf",
        "documentKind": doc_kind,
        "sourceFile": file_path,
        "fileHash": sha256_file(file_path),
        "pageCount": page_count,
        "pageCountRendered": True,
        "nodes": nodes,
        "diagnostics": {
            "tableCount": total_tables,
            "imageCount": total_images,
            "scannedPages": scanned_pages,
            "totalChars": total_chars,
            "warnings": warnings,
        },
    }


def compute_docx_protected_hashes(doc, protected_regions: list) -> dict:
    hashes = {}
    for region in protected_regions:
        if region == "cover":
            # Cover = first 5 non-empty paragraphs before first Heading 1 or page break
            cover_parts = []
            for idx, p in enumerate(doc.paragraphs):
                style_name = p.style.name if p.style else ""
                if idx > 0 and style_name.startswith("Heading 1"):
                    break
                if idx >= 6:
                    break
                runs_sig = "|".join(
                    f"{r.text}:{r.bold}:{r.italic}:{getattr(r.font, 'name', '')}:{getattr(r.font, 'size', '')}"
                    for r in p.runs
                )
                cover_parts.append(f"{idx}:{style_name}:{p.text}:{runs_sig}")
            hashes["cover"] = sha256_text("\n".join(cover_parts))
        elif region == "header_footer":
            hf_parts = []
            for s_idx, sec in enumerate(doc.sections):
                hdr = "\n".join(p.text for p in sec.header.paragraphs)
                ftr = "\n".join(p.text for p in sec.footer.paragraphs)
                hf_parts.append(f"sec{s_idx}:H={hdr}|F={ftr}")
            hashes["header_footer"] = sha256_text("\n".join(hf_parts))
        elif region.startswith("paragraph:"):
            p_idx = int(region.split(":", 1)[1])
            if 0 <= p_idx < len(doc.paragraphs):
                p = doc.paragraphs[p_idx]
                hashes[region] = sha256_text(f"{p.style.name if p.style else ''}:{p.text}")
            else:
                hashes[region] = "MISSING"
        elif region.startswith("section:"):
            target = region.split(":", 1)[1].strip().lower()
            sec_parts = []
            capturing = False
            for p in doc.paragraphs:
                st = p.style.name if p.style else ""
                if st.startswith("Heading"):
                    if capturing:
                        break
                    if target in p.text.lower():
                        capturing = True
                if capturing:
                    sec_parts.append(f"{st}:{p.text}")
            hashes[region] = sha256_text("\n".join(sec_parts))
    return hashes


def parse_docx(file_path: str) -> dict:
    from docx import Document

    doc = Document(file_path)
    nodes = []
    node_idx = 0
    current_sections = []
    total_chars = 0

    for p_idx, p in enumerate(doc.paragraphs):
        text = p.text.strip()
        if not text:
            continue
        total_chars += len(text)
        style_name = p.style.name if p.style else "Normal"
        node_idx += 1
        if style_name.startswith("Heading"):
            lvl_match = re.search(r"(\d+)", style_name)
            level = int(lvl_match.group(1)) if lvl_match else 1
            if level <= 1:
                current_sections = [text]
            else:
                current_sections = current_sections[: level - 1] + [text]
            nodes.append({
                "nodeId": f"p_{p_idx}",
                "type": "heading",
                "sourceFile": file_path,
                "page": None,
                "sectionPath": list(current_sections),
                "text": text,
                "style": {"styleName": style_name, "level": level, "paragraphIndex": p_idx},
                "bbox": None,
                "offset": p_idx,
                "confidence": 1.0,
            })
        else:
            nodes.append({
                "nodeId": f"p_{p_idx}",
                "type": "paragraph",
                "sourceFile": file_path,
                "page": None,
                "sectionPath": list(current_sections),
                "text": text,
                "style": {"styleName": style_name, "paragraphIndex": p_idx},
                "bbox": None,
                "offset": p_idx,
                "confidence": 1.0,
            })

    for t_idx, tbl in enumerate(doc.tables):
        node_idx += 1
        rows = [[cell.text.strip() for cell in row.cells] for row in tbl.rows]
        flat = "\n".join(" | ".join(r) for r in rows)
        total_chars += len(flat)
        nodes.append({
            "nodeId": f"t_{t_idx}",
            "type": "table",
            "sourceFile": file_path,
            "page": None,
            "sectionPath": list(current_sections),
            "text": flat,
            "style": {"tableIndex": t_idx, "rows": len(rows), "cols": max((len(r) for r in rows), default=0)},
            "bbox": None,
            "offset": node_idx,
            "confidence": 1.0,
        })

    image_count = len(doc.inline_shapes)
    return {
        "format": "docx",
        "documentKind": "structured_docx",
        "sourceFile": file_path,
        "fileHash": sha256_file(file_path),
        "pageCount": None,
        "pageCountRendered": False,
        "nodes": nodes,
        "diagnostics": {
            "tableCount": len(doc.tables),
            "imageCount": image_count,
            "scannedPages": [],
            "totalChars": total_chars,
            "warnings": ["DOCX pagination depends on renderer; pageCount is null until rendered to PDF."],
        },
    }


def parse_xlsx(file_path: str) -> dict:
    import openpyxl

    wb = openpyxl.load_workbook(file_path, data_only=True)
    nodes = []
    node_idx = 0
    total_chars = 0
    for sheet in wb.worksheets:
        rows = []
        for r in sheet.iter_rows(values_only=True):
            if any(c is not None for c in r):
                rows.append(" | ".join("" if c is None else str(c) for c in r))
        text = "\n".join(rows)
        total_chars += len(text)
        node_idx += 1
        nodes.append({
            "nodeId": f"sheet_{node_idx}",
            "type": "table",
            "sourceFile": file_path,
            "page": node_idx,
            "sectionPath": [sheet.title],
            "text": text,
            "style": {"sheet": sheet.title, "rows": len(rows)},
            "bbox": None,
            "offset": node_idx,
            "confidence": 1.0,
        })
    return {
        "format": "xlsx",
        "documentKind": "tabular",
        "sourceFile": file_path,
        "fileHash": sha256_file(file_path),
        "pageCount": len(wb.worksheets),
        "pageCountRendered": True,
        "nodes": nodes,
        "diagnostics": {
            "tableCount": len(wb.worksheets),
            "imageCount": 0,
            "scannedPages": [],
            "totalChars": total_chars,
            "warnings": [],
        },
    }


def parse_pptx(file_path: str) -> dict:
    from pptx import Presentation

    prs = Presentation(file_path)
    nodes = []
    node_idx = 0
    total_tables = 0
    total_images = 0
    total_chars = 0
    for s_idx, slide in enumerate(prs.slides, 1):
        title = slide.shapes.title.text.strip() if slide.shapes.title and slide.shapes.title.text else f"Slide {s_idx}"
        node_idx += 1
        nodes.append({
            "nodeId": f"slide_{s_idx}_title",
            "type": "heading",
            "sourceFile": file_path,
            "page": s_idx,
            "sectionPath": [title],
            "text": title,
            "style": {"level": 1},
            "bbox": None,
            "offset": node_idx,
            "confidence": 1.0,
        })
        for sh in slide.shapes:
            if sh.has_table:
                total_tables += 1
                rows = [" | ".join(c.text.strip() for c in r.cells) for r in sh.table.rows]
                txt = "\n".join(rows)
                total_chars += len(txt)
                node_idx += 1
                nodes.append({
                    "nodeId": f"slide_{s_idx}_t_{node_idx}",
                    "type": "table",
                    "sourceFile": file_path,
                    "page": s_idx,
                    "sectionPath": [title],
                    "text": txt,
                    "style": {"rows": len(rows)},
                    "bbox": None,
                    "offset": node_idx,
                    "confidence": 1.0,
                })
            elif sh.has_text_frame and sh != slide.shapes.title:
                txt = sh.text_frame.text.strip()
                if txt:
                    total_chars += len(txt)
                    node_idx += 1
                    nodes.append({
                        "nodeId": f"slide_{s_idx}_p_{node_idx}",
                        "type": "paragraph",
                        "sourceFile": file_path,
                        "page": s_idx,
                        "sectionPath": [title],
                        "text": txt,
                        "style": {},
                        "bbox": None,
                        "offset": node_idx,
                        "confidence": 1.0,
                    })
            elif sh.shape_type == 13:  # PICTURE
                total_images += 1
    return {
        "format": "pptx",
        "documentKind": "presentation",
        "sourceFile": file_path,
        "fileHash": sha256_file(file_path),
        "pageCount": len(prs.slides),
        "pageCountRendered": True,
        "nodes": nodes,
        "diagnostics": {
            "tableCount": total_tables,
            "imageCount": total_images,
            "scannedPages": [],
            "totalChars": total_chars,
            "warnings": [],
        },
    }


def edit_docx(spec_path: str) -> dict:
    from docx import Document

    with open(spec_path, "r", encoding="utf-8") as f:
        spec = json.load(f)

    source_file = spec["sourceFile"]
    output_file = spec["outputFile"]
    backup_file = spec["backupFile"]
    protected_regions = spec.get("protectedRegions", [])
    operations = spec.get("operations", [])

    if os.path.abspath(source_file) == os.path.abspath(output_file):
        return {"ok": False, "error": "Refusing in-place overwrite without separate outputFile; keep sourceFile intact."}

    os.makedirs(os.path.dirname(os.path.abspath(backup_file)), exist_ok=True)
    os.makedirs(os.path.dirname(os.path.abspath(output_file)), exist_ok=True)
    shutil.copy2(source_file, backup_file)

    doc = Document(source_file)
    before_hashes = compute_docx_protected_hashes(doc, protected_regions)
    applied_ops = []

    for op in operations:
        kind = op.get("type")
        if kind == "replace_paragraph":
            p_idx = int(op["paragraphIndex"])
            new_text = str(op["newText"])
            p = doc.paragraphs[p_idx]
            if p.runs:
                p.runs[0].text = new_text
                for extra_run in p.runs[1:]:
                    extra_run.text = ""
            else:
                p.text = new_text
            applied_ops.append({"type": kind, "paragraphIndex": p_idx})
        elif kind == "update_table_cell":
            t_idx = int(op["tableIndex"])
            r_idx = int(op["rowIndex"])
            c_idx = int(op["colIndex"])
            new_text = str(op["newText"])
            cell = doc.tables[t_idx].rows[r_idx].cells[c_idx]
            if cell.paragraphs and cell.paragraphs[0].runs:
                cell.paragraphs[0].runs[0].text = new_text
                for extra in cell.paragraphs[0].runs[1:]:
                    extra.text = ""
            else:
                cell.text = new_text
            applied_ops.append({"type": kind, "tableIndex": t_idx, "rowIndex": r_idx, "colIndex": c_idx})
        elif kind == "append_to_section":
            heading_match = str(op["sectionHeading"]).strip().lower()
            new_text = str(op["newText"])
            insert_after = None
            in_section = False
            for idx, p in enumerate(doc.paragraphs):
                st = p.style.name if p.style else ""
                if st.startswith("Heading"):
                    if in_section:
                        break
                    if heading_match in p.text.lower():
                        in_section = True
                        insert_after = idx
                elif in_section:
                    insert_after = idx
            if insert_after is None:
                return {"ok": False, "error": f"Section heading not found: {op['sectionHeading']}"}
            new_p = doc.add_paragraph(new_text)
            doc.paragraphs[insert_after]._p.addnext(new_p._p)
            applied_ops.append({"type": kind, "sectionHeading": op["sectionHeading"]})
        else:
            return {"ok": False, "error": f"Unsupported DOCX edit operation: {kind}"}

    doc.save(output_file)

    # Re-open saved output to verify structural validity & protected region hashes
    reopened = Document(output_file)
    after_hashes = compute_docx_protected_hashes(reopened, protected_regions)
    violated_regions = [r for r in protected_regions if before_hashes.get(r) != after_hashes.get(r)]

    return {
        "ok": len(violated_regions) == 0,
        "sourceFile": source_file,
        "backupFile": backup_file,
        "outputFile": output_file,
        "appliedOperations": applied_ops,
        "protectedBefore": before_hashes,
        "protectedAfter": after_hashes,
        "violatedProtectedRegions": violated_regions,
        "tableCount": len(reopened.tables),
        "paragraphCount": len(reopened.paragraphs),
    }


def validate_export(file_path: str) -> dict:
    if not os.path.isfile(file_path):
        return {"ok": False, "issues": [f"Output file does not exist: {file_path}"]}
    ext = Path(file_path).suffix.lower()
    issues = []
    size_bytes = os.path.getsize(file_path)
    if size_bytes == 0:
        issues.append("Output file is 0 bytes")
        return {"ok": False, "format": ext.lstrip("."), "bytes": 0, "issues": issues}

    if ext == ".pdf":
        import pymupdf

        doc = pymupdf.open(file_path)
        pages = len(doc)
        doc.close()
        return {
            "ok": pages > 0 and len(issues) == 0,
            "format": "pdf",
            "bytes": size_bytes,
            "openable": True,
            "pageCount": pages,
            "pageCountRendered": True,
            "issues": issues,
        }
    elif ext == ".docx":
        from docx import Document

        if not zipfile.is_zipfile(file_path):
            return {"ok": False, "format": "docx", "bytes": size_bytes, "openable": False, "issues": ["Invalid OOXML ZIP container"]}
        doc = Document(file_path)
        headings = [p.text.strip() for p in doc.paragraphs if p.style and p.style.name.startswith("Heading") and p.text.strip()]
        return {
            "ok": len(issues) == 0,
            "format": "docx",
            "bytes": size_bytes,
            "openable": True,
            "paragraphCount": len(doc.paragraphs),
            "headingCount": len(headings),
            "tableCount": len(doc.tables),
            "imageCount": len(doc.inline_shapes),
            "pageCount": None,
            "pageCountRendered": False,
            "issues": issues,
        }
    return {"ok": True, "format": ext.lstrip("."), "bytes": size_bytes, "openable": True, "pageCount": None, "pageCountRendered": False, "issues": issues}


def render_pdf_page(file_path: str, page_num: int = 1, scale: float = 1.35) -> dict:
    import pymupdf

    if not os.path.isfile(file_path):
        return {"ok": False, "error": f"PDF file not found: {file_path}"}
    doc = pymupdf.open(file_path)
    try:
        page_count = len(doc)
        if page_count == 0:
            return {"ok": False, "error": "PDF has 0 pages"}
        clamped_page = max(1, min(page_count, int(page_num)))
        clamped_scale = max(0.5, min(2.5, float(scale)))
        page = doc[clamped_page - 1]
        pix = page.get_pixmap(matrix=pymupdf.Matrix(clamped_scale, clamped_scale), alpha=False)
        png_bytes = pix.tobytes("png")
        b64 = base64.b64encode(png_bytes).decode("ascii")
        return {
            "ok": True,
            "page": clamped_page,
            "pageCount": page_count,
            "width": pix.width,
            "height": pix.height,
            "scale": round(clamped_scale, 2),
            "dataUrl": f"data:image/png;base64,{b64}",
        }
    finally:
        doc.close()


def main():
    if len(sys.argv) < 3:
        print(json.dumps({"ok": False, "error": "Usage: doc_engine.py <parse|edit-docx|validate-export|render-pdf-page> <target>"}))
        sys.exit(2)
    cmd = sys.argv[1]
    target = sys.argv[2]
    try:
        if cmd == "parse":
            ext = Path(target).suffix.lower()
            if ext == ".pdf":
                res = parse_pdf(target)
            elif ext == ".docx":
                res = parse_docx(target)
            elif ext == ".xlsx":
                res = parse_xlsx(target)
            elif ext == ".pptx":
                res = parse_pptx(target)
            else:
                res = {"ok": False, "error": f"Unsupported binary format for python engine: {ext}"}
            print(json.dumps(res, ensure_ascii=False))
        elif cmd == "render-pdf-page":
            page_num = int(sys.argv[3]) if len(sys.argv) >= 4 else 1
            scale = float(sys.argv[4]) if len(sys.argv) >= 5 else 1.35
            print(json.dumps(render_pdf_page(target, page_num, scale), ensure_ascii=False))
        elif cmd == "edit-docx":
            print(json.dumps(edit_docx(target), ensure_ascii=False))
        elif cmd == "validate-export":
            print(json.dumps(validate_export(target), ensure_ascii=False))
        else:
            print(json.dumps({"ok": False, "error": f"Unknown command: {cmd}"}))
            sys.exit(2)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
