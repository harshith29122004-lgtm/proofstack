import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

async function getAvailablePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForApi(url, child) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`ProofStack API exited before becoming ready (code ${child.exitCode}).`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch {
      // The server may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('ProofStack API did not become ready within five seconds.');
}

test('API validates uploads, indexes evidence, and exposes workspace endpoints', async (t) => {
  const port = await getAvailablePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const isolatedDirectory = await mkdtemp(path.join(tmpdir(), 'proofstack-api-'));
  const entrypoint = fileURLToPath(new URL('./index.js', import.meta.url));
  const child = spawn(process.execPath, [entrypoint], {
    cwd: isolatedDirectory,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', resolve);
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 1500);
      timeout.unref();
    });
    await rm(isolatedDirectory, { recursive: true, force: true });
  });

  try {
    const healthResponse = await waitForApi(`${baseUrl}/api/health`, child);
    const health = await healthResponse.json();
    assert.equal(health.ok, true);
    assert.equal(health.name, 'ProofStack API');

    const documentsResponse = await fetch(`${baseUrl}/api/documents`);
    assert.equal(documentsResponse.status, 200);
    assert.deepEqual(await documentsResponse.json(), []);

    const overviewResponse = await fetch(`${baseUrl}/api/overview`);
    assert.equal(overviewResponse.status, 200);
    const overview = await overviewResponse.json();
    assert.equal(overview.documents, 0);
    assert.equal(overview.evidenceUnits, 0);

    const invalidQueryResponse = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'abc' }),
    });
    assert.equal(invalidQueryResponse.status, 400);
    assert.match((await invalidQueryResponse.json()).error, /at least 4 characters/i);

    const unsupported = new FormData();
    unsupported.append('files', new Blob(['not a supported document']), 'payload.exe');
    const unsupportedResponse = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      body: unsupported,
    });
    assert.equal(unsupportedResponse.status, 415);
    assert.match((await unsupportedResponse.json()).error, /unsupported file type/i);

    const empty = new FormData();
    empty.append('files', new Blob([]), 'empty.txt');
    const emptyResponse = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      body: empty,
    });
    assert.equal(emptyResponse.status, 400);
    assert.match((await emptyResponse.json()).error, /empty files/i);

    const tooMany = new FormData();
    for (let index = 0; index < 6; index += 1) {
      tooMany.append('files', new Blob([`sample document ${index}`]), `sample-${index}.txt`);
    }
    const tooManyResponse = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      body: tooMany,
    });
    assert.equal(tooManyResponse.status, 413);

    const oversizedCsv = new FormData();
    oversizedCsv.append('files', new Blob(['value\n' + 'x'.repeat(1024 * 1024 + 1)]), 'oversized.csv');
    const oversizedCsvResponse = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      body: oversizedCsv,
    });
    assert.equal(oversizedCsvResponse.status, 422);
    assert.match((await oversizedCsvResponse.json()).error, /could not process/i);

    const validA = new FormData();
    validA.append('files', new Blob(['The launch deadline is Friday and the project owner is Alex.']), 'project-brief.txt');
    const validB = new FormData();
    validB.append('files', new Blob(['The support contact is Morgan and the service window is Monday.']), 'support-brief.txt');
    const [uploadResponseA, uploadResponseB] = await Promise.all([
      fetch(`${baseUrl}/api/documents`, { method: 'POST', body: validA }),
      fetch(`${baseUrl}/api/documents`, { method: 'POST', body: validB }),
    ]);
    assert.equal(uploadResponseA.status, 201);
    assert.equal(uploadResponseB.status, 201);
    const uploadedA = await uploadResponseA.json();
    const uploadedB = await uploadResponseB.json();
    assert.equal(uploadedA.documents.length, 1);
    assert.equal(uploadedB.documents.length, 1);
    assert.ok(uploadedA.totalChunks > 0);
    assert.ok(uploadedB.totalChunks > 0);

    const queryResponse = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'launch deadline Friday' }),
    });
    assert.equal(queryResponse.status, 200);
    const query = await queryResponse.json();
    assert.equal(query.sources.length, 1);
    assert.match(query.sources[0].excerpt, /deadline is Friday/i);

    assert.equal(query.sources[0].documentId, uploadedA.documents[0].id);
    assert.ok(query.sources[0].chunkId);
    assert.equal(query.coverage, 100);

    const partialCoverageResponse = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'launch deadline Friday absentword' }),
    });
    assert.equal(partialCoverageResponse.status, 200);
    const partialCoverage = await partialCoverageResponse.json();
    assert.equal(partialCoverage.coverage, 75, 'coverage counts only distinct query terms present in retrieved passages');

    const noCoverageResponse = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'unrelatedterm missingphrase' }),
    });
    assert.equal(noCoverageResponse.status, 200);
    assert.equal((await noCoverageResponse.json()).coverage, 0);

    const focusedEvidenceResponse = await fetch(`${baseUrl}/api/documents/${uploadedA.documents[0].id}/evidence?limit=5&chunkId=${query.sources[0].chunkId}`);
    assert.equal(focusedEvidenceResponse.status, 200);
    const focusedEvidence = await focusedEvidenceResponse.json();
    assert.equal(focusedEvidence.focusedChunkId, query.sources[0].chunkId);
    assert.ok(focusedEvidence.evidence.some((item) => item.id === query.sources[0].chunkId));

    const wrongDocumentPassage = await fetch(`${baseUrl}/api/documents/${uploadedB.documents[0].id}/evidence?chunkId=${query.sources[0].chunkId}`);
    assert.equal(wrongDocumentPassage.status, 404);


    const reportCreateResponse = await fetch(`${baseUrl}/api/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'launch deadline Friday' }),
    });
    assert.equal(reportCreateResponse.status, 201);
    const savedReport = await reportCreateResponse.json();
    assert.equal(savedReport.sourceCount, 1);
    assert.ok(savedReport.id);

    const reportList = await fetch(`${baseUrl}/api/reports`).then((response) => response.json());
    assert.equal(reportList.length, 1);
    assert.equal(reportList[0].id, savedReport.id);

    const reportDetail = await fetch(`${baseUrl}/api/reports/${savedReport.id}`).then((response) => response.json());
    assert.equal(reportDetail.sources.length, 1);
    assert.match(reportDetail.sources[0].excerpt, /deadline is Friday/i);

    const reportExportResponse = await fetch(`${baseUrl}/api/reports/${savedReport.id}/export`);
    assert.equal(reportExportResponse.status, 200);
    assert.match(reportExportResponse.headers.get('content-type'), /text\/markdown/);
    assert.match(reportExportResponse.headers.get('content-disposition'), /attachment; filename=/);
    const reportMarkdown = await reportExportResponse.text();
    assert.match(reportMarkdown, /Research question/);
    assert.match(reportMarkdown, /project-brief\.txt/);
    assert.match(reportMarkdown, /deadline is Friday/i);
    assert.match(reportMarkdown, /Verification note/);

    const invalidReport = await fetch(`${baseUrl}/api/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'abc' }),
    });
    assert.equal(invalidReport.status, 400);

    const scopedToFirstDocument = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'service window Monday', documentId: uploadedA.documents[0].id }),
    }).then((response) => response.json());
    assert.equal(scopedToFirstDocument.scope.documentId, uploadedA.documents[0].id);
    assert.equal(scopedToFirstDocument.sources.length, 0);

    const scopedToSecondDocumentResponse = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'service window Monday', documentId: uploadedB.documents[0].id }),
    });
    assert.equal(scopedToSecondDocumentResponse.status, 200);
    const scopedToSecondDocument = await scopedToSecondDocumentResponse.json();
    assert.equal(scopedToSecondDocument.scope.documentName, 'support-brief.txt');
    assert.equal(scopedToSecondDocument.sources.length, 1);

    const unknownScope = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'service window Monday', documentId: 'missing-document' }),
    });
    assert.equal(unknownScope.status, 404);

    const scopedReportResponse = await fetch(`${baseUrl}/api/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'service window Monday', documentId: uploadedB.documents[0].id }),
    });
    assert.equal(scopedReportResponse.status, 201);
    const scopedReport = await scopedReportResponse.json();
    assert.equal(scopedReport.sourceCount, 1);
    assert.equal(scopedReport.scope, 'support-brief.txt');

    const backupResponse = await fetch(`${baseUrl}/api/workspace/export`);
    assert.equal(backupResponse.status, 200);
    assert.match(backupResponse.headers.get('content-type'), /application\/json/);
    assert.match(backupResponse.headers.get('content-disposition'), /proofstack-workspace-backup\.json/);
    const backup = await backupResponse.json();
    assert.equal(backup.format, 'proofstack-workspace');
    assert.equal(backup.version, 1);
    assert.equal(backup.documents.length, 2);
    assert.ok(backup.chunks.length > 0);
    assert.equal(backup.reports.length, 2);

    const afterUpload = await fetch(`${baseUrl}/api/overview`).then((response) => response.json());
    assert.equal(afterUpload.documents, 2);
    assert.ok(afterUpload.evidenceUnits > 0);

    const deleteResponses = await Promise.all([
      fetch(`${baseUrl}/api/documents/${uploadedA.documents[0].id}`, { method: 'DELETE' }),
      fetch(`${baseUrl}/api/documents/${uploadedB.documents[0].id}`, { method: 'DELETE' }),
    ]);
    assert.deepEqual(deleteResponses.map((response) => response.status), [200, 200]);
    const reportAfterDocumentDelete = await fetch(`${baseUrl}/api/reports/${savedReport.id}`);
    assert.equal(reportAfterDocumentDelete.status, 200, 'saved report retains its evidence snapshot after source deletion');

    const scopedReportAfterDocumentDelete = await fetch(`${baseUrl}/api/reports/${scopedReport.id}`).then((response) => response.json());
    assert.equal(scopedReportAfterDocumentDelete.scope.documentName, 'support-brief.txt');
    assert.equal(scopedReportAfterDocumentDelete.sources.length, 1);

    const [reportDelete, scopedReportDelete] = await Promise.all([
      fetch(`${baseUrl}/api/reports/${savedReport.id}`, { method: 'DELETE' }),
      fetch(`${baseUrl}/api/reports/${scopedReport.id}`, { method: 'DELETE' }),
    ]);
    assert.deepEqual([reportDelete.status, scopedReportDelete.status], [200, 200]);
    assert.equal((await fetch(`${baseUrl}/api/reports`).then((response) => response.json())).length, 0);
    assert.equal((await fetch(`${baseUrl}/api/reports/${savedReport.id}`)).status, 404);

    const afterDelete = await fetch(`${baseUrl}/api/overview`).then((response) => response.json());
    assert.equal(afterDelete.documents, 0);
    assert.equal(afterDelete.evidenceUnits, 0);

    const invalidBackupForm = new FormData();
    invalidBackupForm.append('file', new Blob(['not json']), 'broken.json');
    const invalidBackupResponse = await fetch(`${baseUrl}/api/workspace/import`, { method: 'POST', body: invalidBackupForm });
    assert.equal(invalidBackupResponse.status, 422);
    assert.equal((await fetch(`${baseUrl}/api/overview`).then((response) => response.json())).documents, 0);

    const invalidStructure = {
      ...backup,
      chunks: [{ ...backup.chunks[0], documentId: 'missing-document' }],
    };
    const invalidStructureForm = new FormData();
    invalidStructureForm.append('file', new Blob([JSON.stringify(invalidStructure)], { type: 'application/json' }), 'invalid-structure.json');
    const invalidStructureResponse = await fetch(`${baseUrl}/api/workspace/import`, { method: 'POST', body: invalidStructureForm });
    assert.equal(invalidStructureResponse.status, 422);
    assert.equal((await fetch(`${baseUrl}/api/overview`).then((response) => response.json())).documents, 0);

    const duplicateReportIds = {
      ...backup,
      reports: [backup.reports[0], { ...backup.reports[1], id: backup.reports[0].id }],
    };
    const duplicateReportForm = new FormData();
    duplicateReportForm.append('file', new Blob([JSON.stringify(duplicateReportIds)], { type: 'application/json' }), 'duplicate-reports.json');
    const duplicateReportResponse = await fetch(`${baseUrl}/api/workspace/import`, { method: 'POST', body: duplicateReportForm });
    assert.equal(duplicateReportResponse.status, 422);
    assert.match((await duplicateReportResponse.json()).error, /invalid saved report/i);

    const invalidReportScope = {
      ...backup,
      reports: backup.reports.map((report, index) => index === 0
        ? { ...report, scope: { documentId: 42, documentName: null } }
        : report),
    };
    const invalidReportScopeForm = new FormData();
    invalidReportScopeForm.append('file', new Blob([JSON.stringify(invalidReportScope)], { type: 'application/json' }), 'invalid-report-scope.json');
    const invalidReportScopeResponse = await fetch(`${baseUrl}/api/workspace/import`, { method: 'POST', body: invalidReportScopeForm });
    assert.equal(invalidReportScopeResponse.status, 422);
    assert.match((await invalidReportScopeResponse.json()).error, /invalid saved report/i);

    const invalidReportCitation = {
      ...backup,
      reports: backup.reports.map((report, index) => index === 0
        ? { ...report, sources: report.sources.map((source, sourceIndex) => sourceIndex === 0 ? { ...source, relevance: 101 } : source) }
        : report),
    };
    const invalidReportCitationForm = new FormData();
    invalidReportCitationForm.append('file', new Blob([JSON.stringify(invalidReportCitation)], { type: 'application/json' }), 'invalid-report-citation.json');
    const invalidReportCitationResponse = await fetch(`${baseUrl}/api/workspace/import`, { method: 'POST', body: invalidReportCitationForm });
    assert.equal(invalidReportCitationResponse.status, 422);
    assert.match((await invalidReportCitationResponse.json()).error, /invalid report citation/i);

    const restoreForm = new FormData();
    restoreForm.append('file', new Blob([JSON.stringify(backup)], { type: 'application/json' }), 'proofstack-workspace-backup.json');
    const restoreResponse = await fetch(`${baseUrl}/api/workspace/import`, { method: 'POST', body: restoreForm });
    assert.equal(restoreResponse.status, 200);
    const restored = await restoreResponse.json();
    assert.equal(restored.documents, 2);
    assert.equal(restored.evidenceUnits, backup.chunks.length);
    assert.equal(restored.reports, 2);
    assert.equal((await fetch(`${baseUrl}/api/reports`).then((response) => response.json())).length, 2);

    // Only one concurrent write may claim the last available slot.
    const nearlyFull = {
      ...backup,
      documents: Array.from({ length: 999 }, (_, i) => ({
        ...backup.documents[0], id: 'capacity-doc-' + i, chunkCount: 0,
      })),
      chunks: [],
      reports: Array.from({ length: 99 }, (_, i) => ({
        ...backup.reports[0], id: 'capacity-report-' + i,
      })),
    };
    const capacityForm = new FormData();
    capacityForm.append('file', new Blob([JSON.stringify(nearlyFull)]), 'capacity.json');
    assert.equal((await fetch(`${baseUrl}/api/workspace/import`, { method: 'POST', body: capacityForm })).status, 200);
    const uploadAtCapacity = (name) => {
      const form = new FormData();
      form.append('files', new Blob(['capacity test']), name);
      return fetch(`${baseUrl}/api/documents`, { method: 'POST', body: form });
    };
    const lastDocumentResults = await Promise.all([uploadAtCapacity('one.txt'), uploadAtCapacity('two.txt')]);
    assert.deepEqual(lastDocumentResults.map(r => r.status).sort(), [201, 409]);
    const saveReport = () => fetch(`${baseUrl}/api/reports`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'capacity test' }),
    });
    const lastReportResults = await Promise.all([saveReport(), saveReport()]);
    assert.deepEqual(lastReportResults.map(r => r.status).sort(), [201, 409]);
    assert.equal((await fetch(`${baseUrl}/api/documents`).then(r => r.json())).length, 1000);
    assert.equal((await fetch(`${baseUrl}/api/reports`).then(r => r.json())).length, 100);

  } catch (error) {
    if (stderr) error.message += `\nAPI stderr: ${stderr}`;
    throw error;
  }
});


test('startup refuses to overwrite a corrupt workspace file', async () => {
  const isolatedDirectory = await mkdtemp(path.join(tmpdir(), 'proofstack-corrupt-workspace-'));
  const dataDirectory = path.join(isolatedDirectory, 'data');
  const workspaceFile = path.join(dataDirectory, 'workspace.json');
  await mkdir(dataDirectory, { recursive: true });
  const originalContents = '{ this is not valid JSON and must be preserved';
  await writeFile(workspaceFile, originalContents, 'utf8');

  const entrypoint = fileURLToPath(new URL('./index.js', import.meta.url));
  const child = spawn(process.execPath, [entrypoint], {
    cwd: isolatedDirectory,
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  try {
    const exitCode = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('API did not fail promptly for a corrupt workspace.'));
      }, 3000);
      child.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once('exit', (code) => {
        clearTimeout(timeout);
        resolve(code);
      });
    });
    assert.equal(exitCode, 1);
    assert.equal(await readFile(workspaceFile, 'utf8'), originalContents);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rm(isolatedDirectory, { recursive: true, force: true });
  }
});
