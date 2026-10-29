---
name: write-guidance
type: tool-guidance
target_tool: write
priority: 10
token_cost: 110
user-invocable: false
---
## `write` Tool
Create a **new** file with the given content. Creates parent directories automatically.

REQUIRED: path (absolute), content (full file content)

**Prefer `write` for new files.** If the file already exists, `write` replaces it: the old file is kept as `<file>.bak<date-time>` and the result says so. For small changes to an existing file, `edit` is still better.

WHEN TO USE `write`:
- The file does not exist yet and you are creating it from scratch
- You really mean to replace a whole existing file (its old version is backed up automatically)

WHEN TO USE `edit` INSTEAD:
- ANY change to an existing file — bug fixes, refactors, format tweaks, adding a function, renaming a variable, everything. `edit` takes `path` + `edits: [{oldText, newText}]` and patches in place.
- Iterating after a failed test — never retype the whole file

If you need to completely replace an existing file's content, `edit` can still do that: pass the entire current content as `oldText` and the full new content as `newText`. Use `read` first if you don't already have the file's current content.

EXAMPLE:
<tool_call>
<function=write>
<parameter=path>
/tmp/example/new_module.py
</parameter>
<parameter=content>
def hello():
    return 'hi'

</parameter>
</function>
</tool_call>
NOTE: Always use the EXACT file path given in the task, never a placeholder.
