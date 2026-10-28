---
name: read-guidance
type: tool-guidance
target_tool: read
priority: 10
token_cost: 100
user-invocable: false
---
## `read` Tool
Read a file's contents with line numbers using `read`.

REQUIRED: path (absolute path)
OPTIONAL: limit (max lines), offset (start line, 0-indexed)

RULES:
- Always use absolute paths, never relative
- Use limit+offset for large files (read in chunks of 100-200 lines)
- Returns format: "N\tline_content" (tab-separated line number + content)

EXAMPLE:
<tool_call>
<function=read>
<parameter=path>
/absolute/path/to/file.py
</parameter>
</function>
</tool_call>

EXAMPLE with range:
<tool_call>
<function=read>
<parameter=path>
/absolute/path/to/file.py
</parameter>
<parameter=limit>
50
</parameter>
<parameter=offset>
100
</parameter>
</function>
</tool_call>
