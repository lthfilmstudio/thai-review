#!/usr/bin/env python3
"""One-off: 把字母班第一堂（R1-1）的字卡寫進 Google Sheet 新分頁「R1-1」。
複製「中 2-8」分頁版型建立新分頁，清掉複製過來的舊資料列只留表頭，再寫入 6 欄
（中文｜泰文｜目的達拼音｜start_ms｜end_ms｜card_id）。card_id 用 uuid4（見
docs/thai-class-audio-workflow.md §5.1）。拼音照老師字母課投影片寫法；沒有意思的
拼讀音節中文欄留白（Nalin 2026-10-06 拍板）。
預設 dry-run，--write 才真的寫，寫完 read-back 比對。
"""
from __future__ import annotations

import argparse
import csv
import uuid
from pathlib import Path

SA_PATH = Path("/Users/lth/.config/thai-review/sheets-service-account.json")
SHEET_ID = "11yWETpjSLs6B3w1y9LMI2DK5Rn0waUBbAqazenn2xFs"
HEADERS = ["中文", "泰文", "目的達拼音", "start_ms", "end_ms", "card_id"]
SOURCE_TSV = Path("out/alphabet/R1-1.tsv")
TEMPLATE_TAB = "中 2-8"
TARGET_TAB = "R1-1"


def load_rows() -> list[list[str]]:
    rows: list[list[str]] = []
    with SOURCE_TSV.open(newline="", encoding="utf-8") as handle:
        for line in csv.reader(handle, delimiter="\t"):
            if not line:
                continue
            zh, thai, karaoke = line[0], line[1], line[2]
            if not thai or not karaoke:
                raise ValueError(f"缺 thai/拼音：{line}")
            rows.append([zh, thai, karaoke, "", "", str(uuid.uuid4())])
    thais = [r[1] for r in rows]
    if len(set(thais)) != len(thais):
        raise ValueError("泰文有重複")
    return rows


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--write", action="store_true", help="真的寫入 Google Sheet")
    args = parser.parse_args()

    rows = load_rows()
    print(f"新分頁「{TARGET_TAB}」：{len(rows)} 列；mode:", "write" if args.write else "dry-run")
    if not args.write:
        for r in rows:
            print(" ", r[:3])
        return 0

    from google.oauth2 import service_account
    from googleapiclient.discovery import build

    credentials = service_account.Credentials.from_service_account_file(
        SA_PATH, scopes=["https://www.googleapis.com/auth/spreadsheets"]
    )
    service = build("sheets", "v4", credentials=credentials)
    meta = service.spreadsheets().get(spreadsheetId=SHEET_ID, fields="sheets.properties").execute()
    sheets = {s["properties"]["title"]: s["properties"] for s in meta["sheets"]}
    template = sheets.get(TEMPLATE_TAB)
    if not template:
        raise RuntimeError(f"找不到分頁「{TEMPLATE_TAB}」")
    if TARGET_TAB in sheets:
        raise RuntimeError(f"分頁「{TARGET_TAB}」已經存在，不重複建立")

    header = service.spreadsheets().values().get(
        spreadsheetId=SHEET_ID, range=f"'{TEMPLATE_TAB}'!A1:F1",
        valueRenderOption="UNFORMATTED_VALUE",
    ).execute().get("values")
    if header != [HEADERS]:
        raise RuntimeError(f"「{TEMPLATE_TAB}」表頭跟預期不同：{header}")

    dup = service.spreadsheets().batchUpdate(
        spreadsheetId=SHEET_ID,
        body={"requests": [{"duplicateSheet": {
            "sourceSheetId": int(template["sheetId"]),
            "insertSheetIndex": int(template["index"]) + 1,
            "newSheetName": TARGET_TAB,
        }}]},
    ).execute()
    new_sheet_id = dup["replies"][0]["duplicateSheet"]["properties"]["sheetId"]
    row_count = int(dup["replies"][0]["duplicateSheet"]["properties"]["gridProperties"]["rowCount"])
    service.spreadsheets().batchUpdate(
        spreadsheetId=SHEET_ID,
        body={"requests": [{"updateCells": {
            "range": {"sheetId": new_sheet_id, "startRowIndex": 1, "endRowIndex": row_count,
                      "startColumnIndex": 0, "endColumnIndex": len(HEADERS)},
            "fields": "userEnteredValue",
        }}]},
    ).execute()
    print(f"新分頁建立完成 sheetId={new_sheet_id}，已清空 {row_count - 1} 列舊資料")

    service.spreadsheets().values().update(
        spreadsheetId=SHEET_ID, range=f"'{TARGET_TAB}'!A2:F{len(rows) + 1}",
        valueInputOption="RAW", body={"values": rows},
    ).execute()

    after = service.spreadsheets().values().get(
        spreadsheetId=SHEET_ID, range=f"'{TARGET_TAB}'!A:F",
        valueRenderOption="UNFORMATTED_VALUE",
    ).execute().get("values", [])
    body = [r + [""] * (len(HEADERS) - len(r)) for r in after[1:]]
    if after[0] != HEADERS or body != rows:
        raise RuntimeError(f"read-back 不一致：寫入 {len(rows)} 列，讀回 {len(body)} 列")
    print(f"read-back 核對一致：{len(body)} 列")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
