export const APP_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>Scribe Personal</title>
  <style>
    :root {
      color-scheme: light;
      --paper: #f2f4ef;
      --ink: #14292e;
      --muted: #52676a;
      --line: #c7d4cf;
      --field: #e3ebe6;
      --green: #9ac8ad;
      --green-dark: #315f4c;
      --danger: #9b3d37;
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--paper);
      color: var(--ink);
    }
    * { box-sizing: border-box; }
    body { margin: 0; min-width: 320px; }
    button, input, textarea { font: inherit; }
    button, a { color: inherit; }
    a { text-underline-offset: .18em; }
    button {
      min-height: 2.65rem;
      border: 1px solid var(--ink);
      border-radius: .2rem;
      padding: .55rem .85rem;
      background: var(--ink);
      color: var(--paper);
      cursor: pointer;
    }
    button.secondary { background: transparent; color: var(--ink); }
    button.danger { border-color: var(--danger); color: var(--danger); background: transparent; }
    button:disabled { opacity: .5; cursor: not-allowed; }
    :focus-visible { outline: 3px solid #467c67; outline-offset: 3px; }
    .page { width: min(100% - 2rem, 74rem); margin: 0 auto; }
    .masthead {
      display: flex; align-items: baseline; justify-content: space-between; gap: 1rem;
      padding: 2rem 0 1.25rem; border-bottom: 1px solid var(--line);
    }
    h1 { margin: 0; font-size: clamp(1.65rem, 4vw, 2.35rem); letter-spacing: -.045em; }
    .masthead p { margin: 0; color: var(--muted); }
    .intro { max-width: 42rem; padding: 1.5rem 0 1.2rem; }
    .intro p { margin: 0; font-size: 1.04rem; line-height: 1.6; }
    .workspace { display: grid; grid-template-columns: minmax(15rem, .8fr) minmax(0, 1.4fr); gap: 2.5rem; padding: 1rem 0 4rem; }
    h2 { margin: 0 0 1rem; font-size: 1.15rem; letter-spacing: -.02em; }
    h3 { margin: 0; font-size: 1rem; }
    .source-list { display: grid; gap: 0; border-top: 1px solid var(--line); }
    .source-row { padding: .9rem 0; border-bottom: 1px solid var(--line); }
    .source-select { min-height: auto; padding: 0; border: 0; background: transparent; color: var(--ink); text-align: left; font-weight: 650; }
    .source-path, code { font-family: ui-monospace, "SFMono-Regular", Consolas, monospace; font-size: .83rem; overflow-wrap: anywhere; }
    .source-path { display: block; margin-top: .28rem; color: var(--muted); }
    .permission { display: inline-flex; align-items: center; gap: .4rem; margin: .6rem 0 0; font-size: .84rem; color: var(--muted); }
    .permission::before { content: ""; width: .55rem; height: .55rem; border-radius: 50%; background: var(--green); }
    .permission[data-state="pending"]::before { background: #c38a3c; }
    .permission[data-state="revoked"]::before { background: #a75a51; }
    .source-actions { display: flex; flex-wrap: wrap; gap: .45rem; margin-top: .65rem; }
    .source-actions button { min-height: 2.25rem; padding: .35rem .55rem; font-size: .84rem; }
    .panel { border-top: 2px solid var(--ink); padding-top: .8rem; }
    .panel + .panel { margin-top: 2rem; }
    .form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .75rem; }
    label { display: grid; gap: .32rem; color: var(--muted); font-size: .86rem; }
    label.wide { grid-column: 1 / -1; }
    input, textarea {
      width: 100%; border: 1px solid var(--line); border-radius: .15rem;
      padding: .65rem .7rem; background: #fff; color: var(--ink);
    }
    textarea { min-height: 5rem; resize: vertical; }
    .form-actions { display: flex; gap: .55rem; margin-top: .8rem; }
    .hint, .empty, .subtle { color: var(--muted); font-size: .9rem; line-height: 1.5; }
    .hint { margin: .35rem 0 0; }
    .empty { padding: .85rem 0; }
    .job-line, .snapshot-line { padding: .7rem 0; border-bottom: 1px solid var(--line); }
    .job-line p, .snapshot-line p { margin: .25rem 0 0; color: var(--muted); }
    .downloads { display: flex; flex-wrap: wrap; gap: .85rem; margin: .8rem 0; }
    .document-list { display: grid; gap: .35rem; margin: .6rem 0; padding: 0; list-style: none; }
    .document-item { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .5rem; padding: .55rem 0; border-bottom: 1px solid var(--line); }
    .document-item button { min-height: auto; padding: .2rem 0; border: 0; background: transparent; color: var(--green-dark); text-decoration: underline; text-underline-offset: .18em; }
    .preview { margin-top: 1rem; border: 1px solid var(--line); background: var(--field); }
    .preview h3 { padding: .65rem .8rem; border-bottom: 1px solid var(--line); }
    .preview pre { max-height: 30rem; overflow: auto; margin: 0; padding: 1rem; white-space: pre-wrap; overflow-wrap: anywhere; font: .9rem/1.6 ui-monospace, "SFMono-Regular", Consolas, monospace; }
    .notice { min-height: 1.5rem; margin: .8rem 0; color: var(--muted); }
    .notice[data-error="true"] { color: var(--danger); }
    @media (max-width: 760px) {
      .masthead { align-items: flex-start; flex-direction: column; }
      .workspace { grid-template-columns: 1fr; gap: 2.25rem; }
    }
    @media (max-width: 480px) {
      .page { width: min(100% - 1.25rem, 74rem); }
      .form-grid { grid-template-columns: 1fr; }
      label.wide { grid-column: auto; }
      .masthead { padding-top: 1.35rem; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { scroll-behavior: auto !important; animation-duration: .01ms !important; transition-duration: .01ms !important; }
    }
  </style>
</head>
<body>
  <div class="page">
    <header class="masthead">
      <h1>Scribe Personal</h1>
      <p>A private shelf for documents you chose to keep.</p>
    </header>
    <section class="intro" aria-label="About this archive">
      <p>Register a repository, confirm your permission, and refresh it when you choose. Older complete snapshots stay available while a new one is checked.</p>
    </section>
    <p id="notice" class="notice" role="status" aria-live="polite"></p>
    <div class="workspace">
      <aside>
        <section aria-labelledby="sources-heading">
          <h2 id="sources-heading">Your sources</h2>
          <div id="source-list" class="source-list" aria-live="polite"></div>
        </section>
        <section class="panel" aria-labelledby="source-form-heading">
          <h2 id="source-form-heading">Add a source</h2>
          <p class="hint">Only the repository and paths you enter are considered. Registration does not grant acquisition permission. Granting permission confirms that you have authority to acquire and retain these documents.</p>
          <form id="source-form">
            <div class="form-grid">
              <label class="wide">Name
                <input name="displayName" required maxlength="120" autocomplete="off">
              </label>
              <label>GitHub owner
                <input name="owner" required maxlength="100" autocomplete="off">
              </label>
              <label>Repository
                <input name="repository" required maxlength="100" autocomplete="off">
              </label>
              <label>Branch or tag
                <input name="ref" required maxlength="100" value="main" autocomplete="off">
              </label>
              <label>Document limit
                <input name="maxDocuments" type="number" required min="1" max="5" value="5">
              </label>
              <label class="wide">Paths (one per line)
                <textarea name="paths" required maxlength="4000" placeholder="README.md"></textarea>
              </label>
            </div>
            <div class="form-actions">
              <button id="save-source" type="submit">Add source</button>
              <button id="cancel-edit" class="secondary" type="button" hidden>Cancel edit</button>
            </div>
          </form>
        </section>
      </aside>
      <main>
        <section class="panel" aria-labelledby="activity-heading">
          <h2 id="activity-heading">Recent activity</h2>
          <div id="job-list" aria-live="polite"><p class="empty">Choose a source to see its activity.</p></div>
        </section>
        <section class="panel" aria-labelledby="snapshots-heading">
          <h2 id="snapshots-heading">Snapshots and documents</h2>
          <div id="snapshot-list"><p class="empty">Complete snapshots will appear here.</p></div>
          <div id="snapshot-detail"></div>
        </section>
      </main>
    </div>
  </div>
  <script src="/app.js" defer></script>
</body>
</html>`;

export const APP_SCRIPT = String.raw`(() => {
  "use strict";
  const sourceList = document.querySelector("#source-list");
  const sourceForm = document.querySelector("#source-form");
  const jobList = document.querySelector("#job-list");
  const snapshotList = document.querySelector("#snapshot-list");
  const snapshotDetail = document.querySelector("#snapshot-detail");
  const notice = document.querySelector("#notice");
  const saveButton = document.querySelector("#save-source");
  const cancelButton = document.querySelector("#cancel-edit");
  let sources = [];
  let selectedSourceId = "";
  let editingSourceId = "";

  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  }
  function setNotice(message, isError) {
    notice.textContent = message;
    notice.dataset.error = isError ? "true" : "false";
  }
  async function api(path, options) {
    const response = await fetch(path, { credentials: "same-origin", ...options });
    if (!response.ok) {
      let message = "Request failed (" + response.status + ")";
      let body = {};
      try {
        body = await response.json();
      } catch {}
      if (typeof body.error === "string") message = body.error;
      const error = new Error(message);
      if (typeof body.error === "string") error.code = body.error;
      if (typeof body.jobId === "string") error.jobId = body.jobId;
      throw error;
    }
    if (response.headers.get("content-type")?.includes("application/json")) return response.json();
    return response;
  }
  function formValue(name) {
    return sourceForm.elements.namedItem(name).value.trim();
  }
  function sourceInput() {
    const paths = formValue("paths").split(/\r?\n/).map((path) => path.trim()).filter(Boolean);
    return {
      displayName: formValue("displayName"),
      owner: formValue("owner"),
      repository: formValue("repository"),
      ref: formValue("ref"),
      paths,
      maxDocuments: Number(formValue("maxDocuments")),
    };
  }
  function sourcePath(source) {
    return source.owner + "/" + source.repository + " · " + source.ref;
  }
  function renderSources() {
    sourceList.replaceChildren();
    if (!sources.length) {
      sourceList.append(node("p", "No sources yet. Add a repository you have permission to archive.", "empty"));
      return;
    }
    for (const source of sources) {
      const row = node("article", undefined, "source-row");
      const select = node("button", source.displayName, "source-select");
      select.type = "button";
      select.addEventListener("click", () => selectSource(source.sourceId));
      row.append(select, node("span", sourcePath(source), "source-path"));
      const permissionText = source.permissionStatus === "granted"
        ? "Permission granted · rights confirmed"
        : source.permissionStatus === "revoked"
          ? "Permission revoked"
          : "Permission is pending";
      const permission = node("p", permissionText, "permission");
      permission.dataset.state = source.permissionStatus;
      row.append(permission);
      const actions = node("div", undefined, "source-actions");
      const permissionButton = node("button", source.permissionStatus === "granted" ? "Revoke permission" : "Grant permission", "secondary");
      permissionButton.type = "button";
      permissionButton.addEventListener("click", () => changePermission(source));
      const editButton = node("button", "Edit", "secondary");
      editButton.type = "button";
      editButton.addEventListener("click", () => editSource(source));
      const syncButton = node("button", "Manual refresh");
      syncButton.type = "button";
      syncButton.disabled = source.permissionStatus !== "granted" || source.rightsStatus !== "confirmed";
      syncButton.title = syncButton.disabled ? "Grant permission before refreshing this source." : "";
      syncButton.addEventListener("click", () => syncSource(source));
      actions.append(permissionButton, editButton, syncButton);
      row.append(actions);
      sourceList.append(row);
    }
  }
  async function loadSources() {
    sources = await api("/api/v1/sources");
    renderSources();
    if (selectedSourceId && sources.some((source) => source.sourceId === selectedSourceId)) {
      await selectSource(selectedSourceId);
    } else if (sources.length) {
      await selectSource(sources[0].sourceId);
    }
  }
  async function selectSource(sourceId) {
    selectedSourceId = sourceId;
    const snapshots = await api("/api/v1/sources/" + encodeURIComponent(sourceId) + "/snapshots");
    renderSnapshots(snapshots);
    const source = sources.find((item) => item.sourceId === sourceId);
    if (source?.latestSnapshotId) {
      const snapshot = snapshots.find((item) => item.snapshotId === source.latestSnapshotId) || snapshots[0];
      if (snapshot) await showSnapshot(snapshot);
    } else {
      snapshotDetail.replaceChildren(node("p", "No complete snapshot is available yet.", "empty"));
    }
    renderActivity(sourceId);
  }
  function renderActivity(sourceId) {
    jobList.replaceChildren();
    const source = sources.find((item) => item.sourceId === sourceId);
    const latest = source?.latestJob;
    if (!latest) {
      jobList.append(node("p", "No refresh has been run for this source.", "empty"));
      return;
    }
    const line = node("div", undefined, "job-line");
    line.append(node("h3", "Refresh " + latest.status));
    line.append(node("p", "Job " + latest.jobId));
    if (latest.failureReason) line.append(node("p", "Reason: " + latest.failureReason));
    jobList.append(line);
  }
  function renderSnapshots(snapshots) {
    snapshotList.replaceChildren();
    if (!snapshots.length) {
      snapshotList.append(node("p", "No complete snapshots are available yet.", "empty"));
      return;
    }
    for (const snapshot of snapshots) {
      const line = node("div", undefined, "snapshot-line");
      const choose = node("button", snapshot.snapshotId, "source-select");
      choose.type = "button";
      choose.addEventListener("click", () => showSnapshot(snapshot));
      line.append(choose);
      line.append(node("p", snapshot.createdAt + " · " + snapshot.coverageStatus + " coverage"));
      snapshotList.append(line);
    }
  }
  async function showSnapshot(snapshot) {
    const detail = node("section");
    const title = node("h3", "Snapshot " + snapshot.snapshotId);
    detail.append(title);
    const downloads = node("nav", undefined, "downloads");
    downloads.setAttribute("aria-label", "Snapshot downloads");
    for (const [label, format] of [["Combined Markdown", "combined"], ["Manifest", "manifest"], ["ZIP archive", "zip"]]) {
      const link = node("a", label);
      link.href = "/api/v1/snapshots/" + encodeURIComponent(snapshot.snapshotId) + "/artifacts/" + format;
      downloads.append(link);
    }
    detail.append(downloads);
    const list = node("ul", undefined, "document-list");
    detail.append(list);
    snapshotDetail.replaceChildren(detail);
    try {
      const result = await api("/api/v1/snapshots/" + encodeURIComponent(snapshot.snapshotId) + "/documents");
      for (const document of result.documents) {
        const item = node("li", undefined, "document-item");
        const name = node("code", document.sourcePath);
        const actions = node("span");
        const previewButton = node("button", "Preview");
        previewButton.type = "button";
        previewButton.addEventListener("click", () => previewDocument(snapshot.snapshotId, document, detail));
        const download = node("a", "Download");
        download.href = "/api/v1/snapshots/" + encodeURIComponent(snapshot.snapshotId) + "/documents/" + encodeURIComponent(document.id);
        actions.append(previewButton, download);
        item.append(name, actions);
        list.append(item);
      }
    } catch (error) {
      setNotice(error.message, true);
    }
  }
  async function previewDocument(snapshotId, document, detail) {
    try {
      const response = await api("/api/v1/snapshots/" + encodeURIComponent(snapshotId) +
        "/documents/" + encodeURIComponent(document.id));
      const text = await response.text();
      const preview = node("section", undefined, "preview");
      preview.append(node("h3", "Plain-text preview · " + document.sourcePath));
      const pre = node("pre");
      pre.textContent = text;
      preview.append(pre);
      detail.append(preview);
    } catch (error) {
      setNotice(error.message, true);
    }
  }
  function fillForm(source) {
    for (const name of ["displayName", "owner", "repository", "ref", "maxDocuments"]) {
      sourceForm.elements.namedItem(name).value = source[name];
    }
    sourceForm.elements.namedItem("paths").value = source.paths.join("\n");
  }
  function editSource(source) {
    editingSourceId = source.sourceId;
    fillForm(source);
    saveButton.textContent = "Save changes";
    cancelButton.hidden = false;
    sourceForm.elements.namedItem("displayName").focus();
  }
  function resetForm() {
    sourceForm.reset();
    sourceForm.elements.namedItem("ref").value = "main";
      sourceForm.elements.namedItem("maxDocuments").value = "5";
    editingSourceId = "";
    saveButton.textContent = "Add source";
    cancelButton.hidden = true;
  }
  async function changePermission(source) {
    const granted = source.permissionStatus !== "granted";
    if (granted && !window.confirm("Confirm that you have permission to acquire and retain documents from this repository, and have checked their rights.")) {
      return;
    }
    const body = granted
      ? {
          permissionStatus: "granted",
          rightsStatus: "confirmed",
          expectedConfigRevision: source.configRevision,
          expectedCompatibilityFingerprint: source.compatibilityFingerprint,
        }
      : {
          permissionStatus: "revoked",
          rightsStatus: "confirmed",
          expectedConfigRevision: source.configRevision,
          expectedCompatibilityFingerprint: source.compatibilityFingerprint,
        };
    try {
      await api("/api/v1/sources/" + encodeURIComponent(source.sourceId) + "/permission", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      setNotice(granted ? "Permission granted for " + source.displayName + "." : "Permission revoked for " + source.displayName + ".", false);
      await loadSources();
    } catch (error) {
      setNotice(error.message, true);
    }
  }
  async function syncSource(source) {
    try {
      const result = await api("/api/v1/sources/" + encodeURIComponent(source.sourceId) + "/sync", {
        method: "POST",
        headers: { "idempotency-key": crypto.randomUUID() },
      });
      setNotice("Refresh " + result.status + ".", false);
      await loadSources();
      if (result.snapshotId) {
        const snapshots = await api("/api/v1/sources/" + encodeURIComponent(source.sourceId) + "/snapshots");
        const snapshot = snapshots.find((item) => item.snapshotId === result.snapshotId);
        if (snapshot) await showSnapshot(snapshot);
      }
      if (result.jobId) await showJob(result.jobId);
    } catch (error) {
      if (error.code === "publication_state_unknown") {
        if (error.jobId) await showJob(error.jobId);
        setNotice(
          "Snapshot publication outcome is unknown. Check existing Job " + (error.jobId || "") +
            " status before retrying; no retry was started.",
          true,
        );
        return;
      }
      if (error.jobId) await showJob(error.jobId);
      setNotice(error.message, true);
    }
  }
  async function showJob(jobId) {
    try {
      const job = await api("/api/v1/jobs/" + encodeURIComponent(jobId));
      job.failureReason = job.errorCode;
      const line = node("div", undefined, "job-line");
      line.append(node("h3", "Refresh " + job.status));
      line.append(node("p", "Job " + job.jobId));
      if (job.failureReason) line.append(node("p", "Reason: " + job.failureReason));
      jobList.replaceChildren(line);
    } catch (error) {
      setNotice(error.message, true);
    }
  }
  sourceForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const body = sourceInput();
    try {
      if (editingSourceId) {
        const current = sources.find((source) => source.sourceId === editingSourceId);
        if (!current) throw new Error("Source is unavailable. Reload before saving changes.");
        await api("/api/v1/sources/" + encodeURIComponent(editingSourceId), {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...body,
            expectedConfigRevision: current.configRevision,
            expectedCompatibilityFingerprint: current.compatibilityFingerprint,
          }),
        });
        setNotice("Source changes saved.", false);
      } else {
        await api("/api/v1/sources", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        setNotice("Source registered. Permission is pending until you grant it.", false);
      }
      resetForm();
      await loadSources();
    } catch (error) {
      setNotice(error.message, true);
    }
  });
  cancelButton.addEventListener("click", resetForm);
  loadSources().catch((error) => setNotice(error.message, true));
})();`;

export const APP_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
