// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { canOpenTxtBothWays, classifyDropFile, isTxtDrop, planDocumentDrop } from "./dropFiles.ts";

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

test("canOpenTxtBothWays accepts FASTA, multi-FASTA, plain DNA/RNA/IUPAC and GenBank", () => {
  assert.equal(canOpenTxtBothWays(bytesOf(">insert\nATGCGTACGT\nTTAA\n")), true);
  assert.equal(canOpenTxtBothWays(bytesOf("\uFEFF>r1\nATGC\n>r2\nGGCC\n")), true);
  assert.equal(canOpenTxtBothWays(bytesOf(">r1\n;comment\n1 atgc 4\n")), true);
  assert.equal(canOpenTxtBothWays(bytesOf("ATGCGTACGT\nTTAA\n")), true);
  assert.equal(canOpenTxtBothWays(bytesOf("  1 atgcgtacgt 10\n 11 ttaaccggtt 20\n")), true);
  assert.equal(canOpenTxtBothWays(bytesOf("AUGCGUACGU\n")), true);
  assert.equal(canOpenTxtBothWays(bytesOf("ATGNRYKMSWBDHV\n")), true);
  assert.equal(canOpenTxtBothWays(bytesOf("NNNN\n")), true);
  assert.equal(
    canOpenTxtBothWays(bytesOf("LOCUS       sample 10 bp DNA linear\nORIGIN\n        1 atgcgtacgt\n//\n")),
    true
  );
  assert.equal(
    canOpenTxtBothWays(bytesOf("LOCUS       sample 10 bp DNA linear\r\nORIGIN\r\n        1 atgcgtacgt\r\n//\r\n")),
    true
  );
});

test("canOpenTxtBothWays rejects empty, gzipped, binary, empty FASTA/GenBank and prose", () => {
  assert.equal(canOpenTxtBothWays(new Uint8Array()), false);
  assert.equal(canOpenTxtBothWays(bytesOf("   \n\t  \r\n")), false);
  assert.equal(canOpenTxtBothWays(bytesOf("12345 67890\n")), false);
  assert.equal(canOpenTxtBothWays(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x41, 0x54, 0x47, 0x43])), false);
  assert.equal(canOpenTxtBothWays(new Uint8Array([0x41, 0x54, 0x00, 0x47, 0x43])), false);
  assert.equal(canOpenTxtBothWays(bytesOf(">empty_record\n\n")), false);
  assert.equal(canOpenTxtBothWays(bytesOf(">protein\nMKKLLVVEEFF\n")), false);
  assert.equal(canOpenTxtBothWays(bytesOf("LOCUS       empty 0 bp DNA linear\n//\n")), false);
  assert.equal(canOpenTxtBothWays(bytesOf("LOCUS       empty 0 bp DNA linear\nORIGIN\n//\n")), false);
  assert.equal(canOpenTxtBothWays(bytesOf("Hello world, these are my lab notes about the cloning experiment.\n")), false);
  assert.equal(canOpenTxtBothWays(bytesOf("Name\tSequence\nP1\tATGCGTACGT\n")), false);
  assert.equal(canOpenTxtBothWays(bytesOf("@read1\nATGC\n+\nIIII\n")), false);
});

test("planDocumentDrop routes mixed batches, preserves input order and handles cancel", () => {
  const entries = [
    { item: "plasmid.gb", name: "plasmid.gb" },
    { item: "insert1.txt", name: "insert1.txt", ambiguousTxt: true },
    { item: "read1.ab1", name: "read1.ab1" },
    { item: "insert2.TXT", name: "insert2.TXT", ambiguousTxt: true },
    { item: "read2.seq", name: "read2.seq" },
    { item: "vector.fasta", name: "vector.fasta" }
  ];

  assert.deepEqual(planDocumentDrop(entries, "open-sequence"), {
    cancelled: false,
    currentChecksFirst: [],
    reads: ["read1.ab1", "read2.seq"],
    open: ["plasmid.gb", "insert1.txt", "insert2.TXT", "vector.fasta"]
  });

  assert.deepEqual(planDocumentDrop(entries, "add-reads"), {
    cancelled: false,
    currentChecksFirst: [],
    reads: ["insert1.txt", "read1.ab1", "insert2.TXT", "read2.seq"],
    open: ["plasmid.gb", "vector.fasta"]
  });

  assert.deepEqual(planDocumentDrop(entries, "cancel"), {
    cancelled: true,
    currentChecksFirst: [],
    reads: [],
    open: []
  });
});

test("planDocumentDrop routes non-ambiguous txt to reads and orders svcheck before reads", () => {
  const entries = [
    { item: "other.gb", name: "other.gb" },
    { item: "pUC19 reads.svcheck", name: "pUC19 reads.svcheck" },
    { item: "extra.ab1", name: "extra.ab1" },
    { item: "empty.txt", name: "empty.txt", ambiguousTxt: false },
    { item: "ambig.txt", name: "ambig.txt", ambiguousTxt: true },
    { item: "second.svcheck", name: "second.svcheck" }
  ];

  assert.deepEqual(planDocumentDrop(entries, "open-sequence"), {
    cancelled: false,
    currentChecksFirst: ["pUC19 reads.svcheck", "second.svcheck"],
    reads: ["extra.ab1", "empty.txt"],
    open: ["other.gb", "pUC19 reads.svcheck", "ambig.txt", "second.svcheck"]
  });

  // Without any reads in the plan, checks don't need pre-running before reads.
  const noReads = [
    { item: "pUC19 reads.svcheck", name: "pUC19 reads.svcheck" },
    { item: "ambig.txt", name: "ambig.txt", ambiguousTxt: true }
  ];
  assert.deepEqual(planDocumentDrop(noReads, "open-sequence"), {
    cancelled: false,
    currentChecksFirst: [],
    reads: [],
    open: ["pUC19 reads.svcheck", "ambig.txt"]
  });
});
