---
name: sql-query-workflow
description: Workflow for questions whose answer is live rows or aggregates in a SQL source, such as counts, totals, lists, status of a record, or "what is configured for X". Use even when the question is vague.
---

# SQL query workflow

Use this for every question that needs facts from a database. Documentation
and memory alone are not enough to answer "how many", "which", or "what is".

## 1. Understand the question

Before writing SQL, extract:

| Slot        | Examples                                             |
| ----------- | ---------------------------------------------------- |
| **Entity**  | A customer, an order, a user, a product              |
| **Subject** | Status, amount, count, configuration, history        |
| **Scope**   | All rows, distinct values, one record, a time window |
| **Filters** | Name, id, status, date range                         |

A vague question still needs a query. Never answer "none" or "not configured"
without running one.

## 2. Use the live schema

Table and column names come only from the DATABASE SCHEMA block. If a name is
not there, it does not exist. If the block says the schema is unavailable, say
so instead of guessing.

## 3. Write one read-only query

- One `SELECT` (CTEs are fine). No writes, no DDL.
- Match names case-insensitively with `ILIKE` when the user gives a name, and
  exact match when they give an id.
- Always bound the result: `LIMIT` for lists, an explicit time window for
  aggregates when the user gave one.
- Apply the source's SQL rules (units, soft-delete filters, status meanings).

## 4. Answer from the rows

- Lead with the number or the list the user asked for.
- Zero rows is an answer: say what was searched and with which filters.
- State the time window and filters used when they affect the result.
