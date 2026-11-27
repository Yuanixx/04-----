#!/usr/bin/env python3
"""把架构目录中的 JSON 流程定义渲染为可独立打开的 HTML 图表。

输入文件由 ``main`` 中的固定映射声明，字段契约分为 ``workflow`` 与
``dataflow`` 两类；输出写入架构文档的 ``images`` 目录。渲染器直接拼接受信任的
仓库内文档内容，不负责 HTML 转义，因此不应把外部用户输入交给本脚本。缺失的输入
会被跳过，JSON 结构或文件系统错误则直接终止，以便文档构建流水线暴露问题。
"""
import json
from pathlib import Path

TEMPLATE = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{title}</title>
<style>
* {{ margin:0; padding:0; box-sizing:border-box; }}
body {{ font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8f9fa; color: #333; padding: 20px; }}
.container {{ max-width: 1200px; margin: 0 auto; }}
.header {{ margin-bottom: 24px; }}
.header h1 {{ font-size: 24px; font-weight: 600; color: #1a1a2e; }}
.header p {{ font-size: 14px; color: #666; margin-top: 4px; }}
.diagram {{ background: #fff; border-radius: 12px; box-shadow: 0 1px 4px rgba(0,0,0,0.08); padding: 24px; overflow-x: auto; }}
.lanes {{ display: flex; gap: 0; min-height: 400px; position: relative; }}
.lane {{ flex: 1; min-width: 180px; border-right: 1px solid #e8e8e8; padding: 0 12px; position: relative; }}
.lane:last-child {{ border-right: none; }}
.lane-header {{ text-align: center; padding: 8px 4px; font-size: 13px; font-weight: 600; color: #4a4a6a; background: #f0f0f5; border-radius: 6px; margin-bottom: 16px; }}
.lane-header.exception {{ background: #fff3e0; color: #e65100; }}
.nodes {{ display: flex; flex-direction: column; gap: 12px; }}
.node {{ padding: 10px 8px; border-radius: 8px; border: 1.5px solid #e0e0e0; background: #fff; cursor: default; transition: box-shadow 0.15s; position: relative; }}
.node:hover {{ box-shadow: 0 2px 8px rgba(0,0,0,0.1); }}
.node .label {{ font-size: 13px; font-weight: 600; color: #1a1a2e; }}
.node .sublabel {{ font-size: 11px; color: #888; margin-top: 2px; }}
.node.frontend {{ border-left: 3px solid #1976d2; }}
.node.backend {{ border-left: 3px solid #388e3c; }}
.node.database {{ border-left: 3px solid #f57c00; }}
.node.messagebus {{ border-left: 3px solid #7b1fa2; }}
.node.security {{ border-left: 3px solid #d32f2f; }}
.node.highlight {{ background: #e3f2fd; border-color: #90caf9; }}
.phases {{ display: flex; gap: 8px; margin-bottom: 16px; }}
.phase {{ padding: 4px 12px; border-radius: 12px; font-size: 12px; background: #e8eaf6; color: #3949ab; }}
.edge-labels {{ font-size: 10px; color: #999; padding: 4px 0; }}
.group {{ background: #f5f5f5; border-radius: 8px; padding: 12px; margin-bottom: 12px; }}
.group .group-label {{ font-size: 11px; font-weight: 600; color: #666; text-align: center; margin-bottom: 8px; }}
.group.emphasis {{ background: #e8f5e9; }}
.notice {{ margin-bottom: 16px; padding: 12px 16px; border: 1px solid #f0ad4e; background: #fff8e1; border-radius: 8px; color: #6b4f00; }}
.notice a {{ color: inherit; font-weight: 600; }}
.footer {{ text-align: center; margin-top: 16px; font-size: 11px; color: #aaa; }}
</style>
</head>
<body>
<div class="container">
{notice}
<div class="header"><h1>{title}</h1><p>{subtitle}</p></div>
<div class="diagram">
{content}
</div>
<div class="footer">Generated from JSON workflow definition</div>
</div>
</body>
</html>"""


def render_notice(notice):
    """把流程定义中的状态提示渲染为横幅；未配置时返回空字符串。"""
    if not notice:
        return ""

    link = notice.get("link")
    reference = (
        f'请以 <a href="{link["href"]}">{link["label"]}</a> 为准。'
        if link
        else ""
    )
    return (
        '<div class="notice">'
        f'<strong>{notice["label"]}：</strong>{notice["text"]}{reference}'
        '</div>'
    )


def render_workflow(data):
    """渲染泳道工作流并返回 HTML 片段。

    ``data`` 应包含 lane、node、edge 等列表；节点以 ``lane`` 和 ``col`` 定位，group
    可声明连续列区间。函数只生成展示结构，不校验节点引用是否完整，也不写文件。
    """
    lanes = data.get("lanes", [])
    phases = data.get("phases", [])
    nodes = data.get("nodes", [])
    edges = data.get("edges", [])
    groups = data.get("groups", [])

    col_count = max((n.get("col", 0) for n in nodes), default=0) + 1

    # 先按泳道与列建立索引，后续分组节点和散列节点复用同一份定位结果。
    lane_columns = {lane["id"]: {} for lane in lanes}
    for n in nodes:
        l = lane_columns.setdefault(n["lane"], {})
        l.setdefault(n["col"], []).append(n)

    # 边映射保留流程定义中的关系信息；当前静态布局仅在底部列出边文本。
    edge_map = {}
    for e in edges:
        edge_map[(e["from"], e["to"])] = e.get("label", "")

    html = '<div class="phases">' + ''.join(f'<span class="phase">{p["label"]}</span>' for p in phases) + '</div>'
    html += '<div class="lanes">'

    for lane in lanes:
        lid = lane["id"]
        html += f'<div class="lane"><div class="lane-header{lane.get("variant","") and " "+lane["variant"] or ""}">{lane["label"]}</div>'

        # 分组以连续列区间为边界，组内节点不会在后续未分组遍历中重复输出。
        lane_groups = [g for g in groups if g.get("lane") == lid]
        for g in lane_groups:
            css = f'group {g.get("variant", "")}'
            html += f'<div class="{css}"><div class="group-label">{g["label"]}</div>'
            for col in range(g["fromCol"], g["toCol"]+1):
                col_nodes = lane_columns.get(lid, {}).get(col, [])
                for n in col_nodes:
                    ntype = n.get("type", "")
                    html += f'<div class="node {ntype}"><div class="label">{n["label"]}</div>'
                    if n.get("sublabel"):
                        html += f'<div class="sublabel">{n["sublabel"]}</div>'
                    html += '</div>'
            html += '</div>'

        # 未落入任何分组区间的节点按列顺序直接放入泳道。
        for col in range(col_count):
            col_nodes = lane_columns.get(lid, {}).get(col, [])
            for n in col_nodes:
                # 已由分组容器渲染的列在此跳过，避免同一节点出现两次。
                in_group = any(g.get("lane") == lid and g["fromCol"] <= col <= g["toCol"] for g in lane_groups)
                if in_group:
                    continue
                ntype = n.get("type", "")
                html += f'<div class="node {ntype}"><div class="label">{n["label"]}</div>'
                if n.get("sublabel"):
                    html += f'<div class="sublabel">{n["sublabel"]}</div>'
                html += '</div>'

        html += '</div>'

    html += '</div>'  # 泳道容器

    # 当前 HTML 不绘制连线，边及其标签以可审阅的文本清单保留。
    if edges:
        html += '<div class="edge-labels"><strong>流程连线：</strong> '
        for e in edges:
            lbl = f' {e.get("label","")}' if e.get("label") else ""
            html += f'<span>{e["from"]}→{e["to"]}{lbl}; </span>'
        html += '</div>'

    return html

def render_dataflow(data):
    """将阶段化数据流渲染为表格 HTML 片段。

    节点的 ``stage`` 是从零开始的列索引，``row`` 缺省为零；多个同单元格节点按输入
    顺序排列。函数不会修正越界阶段或转义标签，调用者必须提供受信任且结构有效的数据。
    """
    stages = data.get("stages", [])
    nodes = data.get("nodes", [])
    flows = data.get("flows", [])

    stage_count = len(stages)
    max_rows = max((n.get("row", 0) for n in nodes), default=0) + 1

    html = '<table style="border-collapse:collapse;width:100%;">'
    html += '<tr>'
    for s in stages:
        html += f'<th style="padding:8px;background:#f0f0f5;border:1px solid #ddd;font-size:13px;color:#4a4a6a;">{s["label"]}</th>'
    html += '</tr>'

    # 用 (stage, row) 建立稀疏网格，缺失单元格仍输出以维持阶段列对齐。
    grid = {}
    for n in nodes:
        grid[(n["stage"], n.get("row", 0))] = grid.get((n["stage"], n.get("row", 0)), []) + [n]

    for row in range(max_rows):
        html += '<tr>'
        for stage in range(stage_count):
            html += f'<td style="padding:8px;border:1px solid #eee;vertical-align:top;">'
            cell_nodes = grid.get((stage, row), [])
            for n in cell_nodes:
                ntype = n.get("type", "")
                tag = n.get("tag", "")
                html += f'<div class="node {ntype}" style="margin-bottom:8px;">'
                html += f'<div class="label">{n["label"]}</div>'
                if n.get("sublabel"):
                    html += f'<div class="sublabel">{n["sublabel"]}</div>'
                if tag:
                    html += f'<div style="font-size:10px;color:#999;margin-top:2px;">{tag}</div>'
                html += '</div>'
            html += '</td>'
        html += '</tr>'
    html += '</table>'

    if flows:
        html += '<div class="edge-labels" style="margin-top:12px;"><strong>数据流：</strong> '
        for f in flows:
            lbl = f' {f.get("label","")}' if f.get("label") else ""
            cls = f.get("classification", "")
            html += f'<span>{f["from"]}→{f["to"]}{lbl}{" ["+cls+"]" if cls else ""}; </span>'
        html += '</div>'

    return html

def main():
    """读取已登记的流程定义并把生成结果写入文档图片目录。

    该入口会创建输出目录并覆盖同名 HTML；它不清理旧文件，也不执行浏览器截图。
    """
    repo_root = Path(__file__).resolve().parents[2]
    docs_dir = repo_root / "docs" / "02-系统架构"
    images_dir = docs_dir / "图稿"
    images_dir.mkdir(parents=True, exist_ok=True)

    files = {
        "02-认证流程图.json": "02-认证流程图.html",
        "03-笔记发布流程图.json": "03-笔记发布流程图.html",
        "04-Feed推荐流程图.json": "04-Feed推荐流程图.html",
        "08-训练流程图.json": "08-训练流程图.html",
    }

    for json_file, html_file in files.items():
        json_path = docs_dir / json_file
        if not json_path.exists():
            print(f"Skip: {json_file} not found")
            continue

        with json_path.open("r", encoding="utf-8") as f:
            data = json.load(f)

        diagram_type = data.get("diagram_type", "workflow")
        meta = data.get("meta", {})
        title = meta.get("title", "Flow Diagram")
        subtitle = meta.get("subtitle", "")
        notice = render_notice(meta.get("notice"))

        if diagram_type == "dataflow":
            content = render_dataflow(data)
        else:
            content = render_workflow(data)

        html = TEMPLATE.format(title=title, subtitle=subtitle, notice=notice, content=content)

        out_path = images_dir / html_file
        with out_path.open("w", encoding="utf-8", newline="\n") as f:
            f.write(f"{html}\n")
        print(f"Generated: {out_path}")

if __name__ == "__main__":
    main()
