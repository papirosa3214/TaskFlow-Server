---
name: pdf-report
description: Produce a PDF report from data, with charts and a layout pass.
triggers: pdf, report, отчет, отчёт, документ
---

# PDF report

- Build charts as images first (matplotlib), then compose the PDF.
- Validate the geometry before delivery: page count, overflow, font embedding.
- Deliver the PDF file itself, not a description of it.
