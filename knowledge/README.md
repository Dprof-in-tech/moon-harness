# Knowledge

Markdown pages in this directory (any depth) are the assistant's standing
knowledge about your domain: what things mean, how a lifecycle works, why a
status exists. The router picks the pages relevant to a question and they are
added to the prompt.

Each page needs frontmatter with a one-line `description`. The router chooses
pages from that line alone, so say what question the page answers.

```markdown
---
description: What each order status means and which transitions are allowed.
---

# Order lifecycle

...
```

The page key is the file name without `.md` (`order-lifecycle`). Use it in
`knowledgePages` on a source in `src/domain/` to pin a page to every query
against that source.

Keep pages short and factual. Every attached page is sent to the model in
full, so this is not the place for long reference documents.

This file is not loaded as a page.
