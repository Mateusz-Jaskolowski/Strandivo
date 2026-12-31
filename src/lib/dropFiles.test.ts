// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReadFile, parseSequenceFile } from "../doc/fileio.ts";
import { canOpenTxtBothWays, classifyDropFile, classifyTxtContent, isTxtDrop, planDocumentDrop, unsupportedTxtMessage } from "./dropFiles.ts";

const bytesOf = (text: string) => new TextEncoder().encode(text);

test("classifyDropFile separates txt, unambiguous reads, checks and other sequence files", () => {
  for (const name of ["insert.txt", "INSERT.TXT", "folder/Read.Txt"]) {
    assert.equal(classifyDropFile(name), "txt");
    assert.equal(isTxtDrop(name), true);
  }
  for (const name of ["trace.ab1", "trace.ABI", "trace.ab!", "read.seq", "read.SEQ", "reads.fastq", "reads.FQ"]) {
    assert.equal(classifyDropFile(name), "read");
    assert.equal(isTxtDrop(name), false);
  }
  for (const name of ["pUC19 reads.svcheck", "CHECK.SVCHECK"]) {
    assert.equal(classifyDropFile(name), "check");
  }
  for (const name of ["plasmid.gb", "plasmid.gbk", "plasmid.dna", "insert.fasta", "insert.fa", "noext"]) {
    assert.equal(classifyDropFile(name), "other");
  }
});

test("classifyTxtContent accepts FASTA, multi-FASTA, plain IUPAC/gapped DNA/RNA and GenBank", () => {
  for (const text of [
    ">insert\nATGCGTACGT\nTTAA\n",
    "\uFEFF>r1\nATGC\n>r2\nGGCC\n",
    ">r1\n;comment\n1 atgc 4\n",
    "   >r1\nATGC\n",
    ">r1\nATGC\n  >r2\nGGCC\n",
    "\n\n>r1\nACGT\n",
    "ATGCGTACGT\nTTAA\n",
    "  1 atgcgtacgt 10\n 11 ttaaccggtt 20\n",
    "AUGCGUACGU\n",
    "ATGNRYKMSWBDHV\n",
    "RYSWKMBDHV\n",
    "ACGT----GAT\n",
    "NNNN\n",
    "LOCUS       sample 10 bp DNA linear\nORIGIN\n        1 atgcgtacgt\n//\n",
    "LOCUS       sample 10 bp DNA linear\r\nORIGIN\r\n        1 atgcgtacgt\r\n//\r\n"
  ]) {
    assert.equal(classifyTxtContent(bytesOf(text)), "both", text);
    assert.equal(canOpenTxtBothWays(bytesOf(text)), true, text);
  }
});

test("classifyTxtContent recognizes FASTQ-in-.txt as read-only and rejects unsupported text", () => {
  assert.equal(classifyTxtContent(bytesOf("@read1\nATGC\n+\nIIII\n")), "read");
  assert.equal(canOpenTxtBothWays(bytesOf("@read1\nATGC\n+\nIIII\n")), false);

  assert.equal(classifyTxtContent(new Uint8Array()), "unsupported");
  assert.equal(classifyTxtContent(bytesOf("   \n\t  \r\n")), "unsupported");
  assert.equal(classifyTxtContent(bytesOf("12345 67890\n")), "unsupported");
  assert.equal(classifyTxtContent(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x41, 0x54, 0x47, 0x43])), "unsupported");
  assert.equal(classifyTxtContent(new Uint8Array([0x41, 0x54, 0x00, 0x47, 0x43])), "unsupported");
  assert.equal(classifyTxtContent(bytesOf(">empty_record\n\n")), "unsupported");
  assert.equal(classifyTxtContent(bytesOf(">empty\n\n>r\nACGT\n")), "unsupported");
  assert.equal(classifyTxtContent(bytesOf(">protein\nMKKLLVVEEFF\n")), "unsupported");
  assert.equal(classifyTxtContent(bytesOf("LOCUS       empty 0 bp DNA linear\n//\n")), "unsupported");
  assert.equal(classifyTxtContent(bytesOf("LOCUS       empty 0 bp DNA linear\nORIGIN\n//\n")), "unsupported");
  assert.equal(
    classifyTxtContent(
      bytesOf("LOCUS       dna 4 bp DNA linear\nORIGIN\n        1 acgt\n//\nLOCUS       prot 5 aa PRT linear\nORIGIN\n        1 mkllf\n//\n")
    ),
    "unsupported"
  );
  assert.equal(
    classifyTxtContent(
      bytesOf("LOCUS       dna 4 bp DNA linear\nORIGIN\n        1 acgt\n//\nLOCUS       prot 5 aa PRT linear\nORIGIN\n        1 mksvv\n//\n")
    ),
    "unsupported"
  );
  assert.equal(
    classifyTxtContent(bytesOf("LOCUS       sample 4 bp DNA linear\nORIGIN\n1 acgt\n//\n")),
    "unsupported"
  );
  assert.equal(
    classifyTxtContent(bytesOf("LOCUS       sample 8 bp DNA linear\nORIGIN\n        1 acgt\n5 ggcc\n//\n")),
    "unsupported"
  );
  assert.equal(
    classifyTxtContent(bytesOf("LOCUS       sample 4 bp DNA linear\nORIGIN:\n        1 acgt\n//\n")),
    "unsupported"
  );
  assert.equal(
    classifyTxtContent(bytesOf("LOCUS:      sample 4 bp DNA linear\nORIGIN\n        1 acgt\n//\n")),
    "unsupported"
  );
  assert.equal(
    classifyTxtContent(bytesOf("LOCUS       first 4 bp DNA linear\nLOCUS       second 4 bp DNA linear\nORIGIN\n        1 acgt\n//\n")),
    "unsupported"
  );
  assert.equal(
    classifyTxtContent(bytesOf("LOCUS       s1 4 bp DNA linear\nORIGIN\n        1 acgt\n          //\nLOCUS       s2 4 bp DNA linear\nORIGIN\n        1 ggcc\n//\n")),
    "unsupported"
  );
  assert.equal(
    classifyTxtContent(bytesOf("LOCUS       s1 4 bp DNA linear\nORIGIN\n        1 acgt\n// note=x\nLOCUS       s2 4 bp DNA linear\nORIGIN\n        1 ggcc\n//\n")),
    "unsupported"
  );
  assert.equal(
    classifyTxtContent(bytesOf("LOCUS       sample 4 bp DNA linear\n          ORIGIN\n        1 acgt\n//\n")),
    "unsupported"
  );
  assert.equal(
    classifyTxtContent(
      bytesOf("LOCUS       dna1 4 bp DNA linear\nORIGIN\n        1 acgt\n//\nLOCUS       dna2 4 bp DNA linear\nORIGIN\n        1 ggcc\n//\n")
    ),
    "both"
  );
  assert.equal(classifyTxtContent(bytesOf("Hello world, these are my lab notes about the cloning experiment.\n")), "unsupported");
  assert.equal(classifyTxtContent(bytesOf("Name\tSequence\nP1\tATGCGTACGT\n")), "unsupported");
  assert.equal(classifyTxtContent(bytesOf("@bad\nATGC\n+\nII\n")), "unsupported");
  assert.equal(classifyTxtContent(bytesOf("@r\nACGT\n+\nI II\n")), "unsupported");

  assert.match(unsupportedTxtMessage("foo.txt", new Uint8Array([0x1f, 0x8b, 0x08])), /compressed/i);
  assert.match(unsupportedTxtMessage("empty.txt", bytesOf("  \n")), /doesn't contain a sequence/i);
  assert.match(unsupportedTxtMessage("notes.txt", bytesOf("Hello world")), /doesn't contain a DNA sequence/i);
});

test("accepted .txt formats agree between parseSequenceFile and parseReadFile", async () => {
  const cases: { name: string; text: string; expected: string[] }[] = [
    { name: "comment.txt", text: ">r1\n;comment\n1 atgc 4\n", expected: ["atgc"] },
    { name: "indented.txt", text: "   >r1\nATGC\n", expected: ["ATGC"] },
    { name: "leading-blank.txt", text: "\n>r\nACGT\n", expected: ["ACGT"] },
    { name: "multi-indented.txt", text: ">r1\nATGC\n  >r2\nGGCC\n", expected: ["ATGC", "GGCC"] },
    { name: "bom.txt", text: "\uFEFF>r1\nATGC\n>r2\nTTAA\n", expected: ["ATGC", "TTAA"] },
    { name: "iupac.txt", text: "RYSWKMBDHV\n", expected: ["RYSWKMBDHV"] },
    { name: "gapped.txt", text: "ACGT----GAT\n", expected: ["ACGTGAT"] },
    { name: "gb.txt", text: "LOCUS       sample 10 bp DNA linear\nORIGIN\n        1 atgcgtacgt\n//\n", expected: ["atgcgtacgt"] },
    { name: "gb-prt-name.txt", text: "LOCUS       p-PRT-1 4 bp DNA linear\nORIGIN\n        1 acgt\n//\n", expected: ["acgt"] },
    {
      name: "gb-comment-locus.txt",
      text: "LOCUS       sample 4 bp DNA linear\nCOMMENT     First line\n            LOCUS name.\nORIGIN\n        1 acgt\n//\n",
      expected: ["acgt"]
    },
    { name: "gb-multi.txt", text: "LOCUS       s1 4 bp DNA linear\nORIGIN\n        1 acgt\n//\nLOCUS       s2 4 bp DNA linear\nORIGIN\n        1 ggcc\n//\n", expected: ["acgt", "ggcc"] }
  ];
  for (const c of cases) {
    const bytes = bytesOf(c.text);
    assert.equal(classifyTxtContent(bytes), "both", c.name);
    const seqs = await parseSequenceFile(bytes, c.name);
    const reads = await parseReadFile(bytes, c.name);
    assert.deepEqual(
      seqs.sequences.map(s => String(s.sequence).toUpperCase()),
      c.expected.map(s => s.toUpperCase()),
      `parseSequenceFile mismatch for ${c.name}`
    );
    assert.deepEqual(
      reads.map(r => r.sequence.toUpperCase()),
      c.expected.map(s => s.toUpperCase()),
      `parseReadFile mismatch for ${c.name}`
    );
  }

  // FASTQ renamed .txt parses as FASTQ with Phred qualities, not stripped letters.
  const fq = bytesOf("@read1\nATGC\n+\nIIII\n");
  assert.equal(classifyTxtContent(fq), "read");
  const fqReads = await parseReadFile(fq, "reads.txt");
  assert.deepEqual(fqReads, [{ name: "reads", sequence: "ATGC", qualities: [40, 40, 40, 40], chromatogram: null }]);
});

test("planDocumentDrop routes mixed batches, preserves input order and handles cancel", () => {
  const entries = [
    { item: "plasmid.gb", name: "plasmid.gb" },
    { item: "insert1.txt", name: "insert1.txt", txtContent: "both" as const },
    { item: "read1.ab1", name: "read1.ab1" },
    { item: "insert2.TXT", name: "insert2.TXT", txtContent: "both" as const },
    { item: "read2.seq", name: "read2.seq" },
    { item: "vector.fasta", name: "vector.fasta" }
  ];

  assert.deepEqual(planDocumentDrop(entries, "open-sequence"), {
    cancelled: false,
    currentChecksFirst: [],
    reads: ["read1.ab1", "read2.seq"],
    open: ["plasmid.gb", "insert1.txt", "insert2.TXT", "vector.fasta"],
    rejected: []
  });

  assert.deepEqual(planDocumentDrop(entries, "add-reads"), {
    cancelled: false,
    currentChecksFirst: [],
    reads: ["insert1.txt", "read1.ab1", "insert2.TXT", "read2.seq"],
    open: ["plasmid.gb", "vector.fasta"],
    rejected: []
  });

  assert.deepEqual(planDocumentDrop(entries, "cancel"), {
    cancelled: true,
    currentChecksFirst: [],
    reads: [],
    open: [],
    rejected: []
  });
});

test("planDocumentDrop routes read-only txt to reads, rejects unsupported txt and orders svcheck before reads", () => {
  const entries = [
    { item: "other.gb", name: "other.gb" },
    { item: "pUC19 reads.svcheck", name: "pUC19 reads.svcheck" },
    { item: "extra.ab1", name: "extra.ab1" },
    { item: "fastq-read.txt", name: "fastq-read.txt", txtContent: "read" as const },
    { item: "notes.txt", name: "notes.txt", txtContent: "unsupported" as const },
    { item: "ambig.txt", name: "ambig.txt", txtContent: "both" as const },
    { item: "second.svcheck", name: "second.svcheck" }
  ];

  assert.deepEqual(planDocumentDrop(entries, "open-sequence"), {
    cancelled: false,
    currentChecksFirst: ["pUC19 reads.svcheck", "second.svcheck"],
    reads: ["extra.ab1", "fastq-read.txt"],
    open: ["other.gb", "pUC19 reads.svcheck", "ambig.txt", "second.svcheck"],
    rejected: ["notes.txt"]
  });

  // Without any reads in the plan, checks don't need pre-running before reads.
  const noReads = [
    { item: "pUC19 reads.svcheck", name: "pUC19 reads.svcheck" },
    { item: "ambig.txt", name: "ambig.txt", txtContent: "both" as const }
  ];
  assert.deepEqual(planDocumentDrop(noReads, "open-sequence"), {
    cancelled: false,
    currentChecksFirst: [],
    reads: [],
    open: ["pUC19 reads.svcheck", "ambig.txt"],
    rejected: []
  });
});
