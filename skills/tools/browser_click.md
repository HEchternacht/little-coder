---
name: browser-click-guidance
type: tool-guidance
target_tool: BrowserClick
priority: 7
token_cost: 90
user-invocable: false
---
## BrowserClick Tool
Click an element by CSS selector OR by ARIA role+name.

RULES:
- Prefer role+name over CSS selectors when the element has an accessible name.
- Never click without first extracting the page — you need to know what links exist.
- If the click fails with "Error clicking", the selector was probably wrong; extract and choose a different target rather than guessing again.

EXAMPLE (role+name):
<tool_call>
<function=BrowserClick>
<parameter=role>
link
</parameter>
<parameter=name>
Edit this page
</parameter>
</function>
</tool_call>

EXAMPLE (CSS):
<tool_call>
<function=BrowserClick>
<parameter=selector>
a.external
</parameter>
</function>
</tool_call>
