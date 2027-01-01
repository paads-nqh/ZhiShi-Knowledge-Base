"""答辩演示用：列出库内保存的原件（BLOB 副本），证明文件在 kb.db 里。"""
import sqlite3
import sys
from pathlib import Path

db = Path(__file__).resolve().parent.parent / "data" / "kb.db"
print(f"数据库文件：{db}")
print(f"文件大小：{db.stat().st_size/1024/1024:.2f} MB\n")

conn = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True)
rows = conn.execute(
    "SELECT o.doc_id, o.filename, length(o.data) AS bytes, d.title, d.char_count "
    "FROM originals o LEFT JOIN documents d ON d.id=o.doc_id ORDER BY o.doc_id").fetchall()

print(f"{'doc_id':>6}  {'原件字节':>10}  {'正文字数':>8}  文件名 / 标题")
print("-" * 88)
total = 0
for doc_id, name, size, title, chars in rows:
    total += size or 0
    print(f"{doc_id:>6}  {size or 0:>10}  {chars or 0:>8}  {name or ''} | {(title or '')[:28]}")
print("-" * 88)
print(f"原件共 {len(rows)} 个，合计 {total/1024/1024:.2f} MB；其余是正文、全文索引和回收站。")

# 抽一条，写出到临时文件，证明可以还原成可打开的原件
if rows:
    doc_id, name, size = rows[0][0], rows[0][1], rows[0][2]
    data = conn.execute("SELECT data FROM originals WHERE doc_id=?", (doc_id,)).fetchone()[0]
    out = Path.home() / "Desktop" / f"演示导出_{doc_id}_{name or 'original'}"
    out.write_bytes(data)
    print(f"\n已把 doc_id={doc_id} 的原件导出到：{out}")
    print(f"签名前 4 字节：{data[:4]!r}（PDF 为 b'%PDF'，DOCX/XLSX 为 b'PK\\x03\\x04'）")
