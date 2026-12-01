"""
Parallel Manga Batch Ingestion Workflow for `/forge`.

Reads a directory of manga page images in crisp batches of 4-5 original images
(never stitching 10-20 pages into a blurry tall strip), extracts verbatim dialogue,
character voice/tics, panel actions, visual atmosphere, and plot clues, then merges
them into a single ordered Markdown transcript ready for `forge_save_artifact`.

Args:
  image_paths: list[str]  # Ordered absolute paths to manga page images (png/jpg/webp)
  chapter_label: str      # e.g. "第 1 话"
  batch_size: int         # Optional, default 4 (recommended 4-5)
  model: str              # Optional, default "flash"
"""

image_paths = args.get("image_paths", [])
chapter_label = args.get("chapter_label", "未命名话数")
batch_size = max(1, min(6, int(args.get("batch_size", 4))))
model = args.get("model", "flash")

if not image_paths:
    result = {"ok": False, "error": "image_paths is empty"}
else:
    batches = [
        image_paths[i : i + batch_size]
        for i in range(0, len(image_paths), batch_size)
    ]

    def make_batch_task(batch_idx, paths):
        start_page = batch_idx * batch_size + 1
        end_page = start_page + len(paths) - 1
        file_list = "\n".join(f"- 第 {start_page + j} 页: {p}" for j, p in enumerate(paths))
        prompt = f"""你是漫画原作考据精读员。请使用 `read_file` 逐张阅读以下 {chapter_label}（第 {start_page}~{end_page} 页）的漫画原图，严格按页码顺序输出结构化精读笔记：

{file_list}

每页必须包含：
1. **分镜事件**：按阅读顺序简述发生了什么。
2. **逐句台词**：尽量原样抄录关键气泡台词，标明说话人、对象及语气/口癖（用于后续还原角色声线）。
3. **画面与氛围**：人物微表情、动作、构图留白、情绪基调与背景细节/伏笔。
4. **新设定标记**：本页首次出现的人物、地点、术语或世界观线索。

要求：忠实原图，不脑补未画出的情节；看不清的小字明确标注[字迹模糊]。"""
        return agent(
            prompt=prompt,
            role=f"Manga Reader P{start_page}-{end_page}",
            model=model,
        )

    batch_outputs = parallel([make_batch_task(idx, b) for idx, b in enumerate(batches)])
    merged_sections = []
    for idx, out in enumerate(batch_outputs):
        start_page = idx * batch_size + 1
        end_page = min(len(image_paths), start_page + batch_size - 1)
        merged_sections.append(f"## {chapter_label} · 第 {start_page}~{end_page} 页\n\n{out}")

    result = {
        "ok": True,
        "chapterLabel": chapter_label,
        "totalPages": len(image_paths),
        "batchCount": len(batches),
        "transcript": "\n\n---\n\n".join(merged_sections),
    }
