<script>
  import { Upload, ClipboardPaste, FileText, TriangleAlert, CircleCheck } from '@lucide/svelte';
  import Modal from '../ui/Modal.svelte';
  import Segmented from '../ui/Segmented.svelte';
  import Switch from '../ui/Switch.svelte';
  import { FORMATS, FORMAT_MAP, detectFormat } from '../../lib/formats/index.js';
  import { TYPE_MAP, questionTitle, normalizeQuestion } from '../../lib/model.js';
  import { correctIsLongest } from '../../lib/quality.js';
  import { app, applyImport, closeModal, notify } from '../../lib/store.svelte.js';

  let source = $state('file');
  let text = $state('');
  let filename = $state('');
  let format = $state('auto');
  // A file usually holds a quiz of its own, so it opens as a new quiz unless the open one is still empty.
  let mode = $state(app.quiz.questions.length ? 'new' : 'replace');
  let dragging = $state(false);
  let fileInput = $state();

  // Imported questions are marked as still to review, unless the user turned that off. Backups keep their own marks.
  const REVIEW_KEY = 'mqe.importReview';
  let review = $state(readReview());
  function readReview() {
    try {
      return localStorage.getItem(REVIEW_KEY) !== 'off';
    } catch {
      return true;
    }
  }
  function saveReview(on) {
    try {
      localStorage.setItem(REVIEW_KEY, on ? 'on' : 'off');
    } catch {
      /* ignore */
    }
  }

  // A ZIP package (Blackboard, ANGEL) is read as bytes, not text.
  let bytes = $state.raw(null);
  const detected = $derived(bytes ? 'lms' : text.trim() ? detectFormat(text, filename) : null);
  const effective = $derived(bytes ? 'lms' : format === 'auto' ? detected : format);

  const parsed = $derived.by(() => {
    if ((!bytes && !text.trim()) || !effective) return null;
    try {
      return { result: FORMAT_MAP[effective].import(bytes ?? text) };
    } catch (e) {
      return { error: e.message };
    }
  });

  async function readFile(file) {
    if (!file) return;
    filename = file.name;
    if (/\.zip$/i.test(file.name)) {
      bytes = new Uint8Array(await file.arrayBuffer());
      text = '';
    } else {
      bytes = null;
      text = await file.text();
    }
  }

  // Opened by pasting outside a text field: start with what was pasted.
  if (app.modalProps.text) {
    source = 'paste';
    text = app.modalProps.text;
  } else if (app.modalProps.paste) {
    // Opened from the AI prompt dialog, to paste the chatbot's reply.
    source = 'paste';
  } else if (app.modalProps.file) {
    readFile(app.modalProps.file);
  }

  function ondrop(e) {
    e.preventDefault();
    dragging = false;
    readFile(e.dataTransfer.files[0]);
  }

  function doImport() {
    if (!parsed?.result) return;
    const n = applyImport(parsed.result, mode, filename, review && effective !== 'json');
    closeModal();
    if (!parsed.result.quizzes) notify(`Imported ${n} question${n === 1 ? '' : 's'} from ${parsed.result.format ?? FORMAT_MAP[effective].label}${mode === 'new' ? ' as a new quiz' : ''}.`, 'success');
    const long = (parsed.result.questions ?? []).filter((q) => correctIsLongest(normalizeQuestion(q, app.quiz.defaults))).length;
    if (long)
      notify(
        `${long === 1 ? 'One imported multiple-choice question has its' : `${long} imported multiple-choice questions have their`} correct answer clearly the longest, which gives it away to students (AI chatbots often do this). Check questions (Alt+C) lists ${long === 1 ? 'it' : 'them'}.`,
        'warning',
        9000
      );
    if (parsed.result.warnings.length) notify(`${parsed.result.warnings.length} warning(s) during import — see the import dialog for details.`, 'warning', 6000);
  }

  const counts = $derived.by(() => {
    const c = {};
    for (const q of parsed?.result?.questions ?? []) c[q.type] = (c[q.type] || 0) + 1;
    return Object.entries(c);
  });
</script>

<Modal
  title="Import questions"
  subtitle="Load questions from a file or paste them as text, such as an AI chatbot's Moodle XML reply. Tip: you can also paste questions anywhere in Moodler to import them."
  width="760px"
  onclose={closeModal}
>
  <div class="row">
    <Segmented
      bind:value={source}
      label="Source"
      options={[
        { value: 'file', label: 'Upload file', icon: Upload },
        { value: 'paste', label: 'Paste text', icon: ClipboardPaste },
      ]}
    />
    <div class="field fmt">
      <select class="select select-sm" bind:value={format} aria-label="Format">
        <option value="auto">Auto-detect format{detected ? ` (${FORMAT_MAP[detected].label})` : ''}</option>
        {#each FORMATS.filter((f) => f.import && !f.binary) as f}<option value={f.id}>{f.label}</option>{/each}
      </select>
    </div>
  </div>

  {#if source === 'file'}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="drop"
      class:dragging
      ondragover={(e) => (e.preventDefault(), (dragging = true))}
      ondragleave={() => (dragging = false)}
      {ondrop}
    >
      {#if filename}
        <FileText size={28} />
        <strong>{filename}</strong>
        <span class="hint">{bytes ? `${Math.round(bytes.length / 1024).toLocaleString()} KB` : `${text.length.toLocaleString()} characters`}</span>
      {:else}
        <Upload size={28} />
        <strong>Drop a file here</strong>
        <span class="hint">Moodle XML (.xml), GIFT / Aiken (.txt, .gift), ExamView RTF (.rtf), Blackboard or ANGEL package (.zip) or project (.json)</span>
      {/if}
      <button class="btn btn-sm" onclick={() => fileInput.click()}>Choose file…</button>
      <input bind:this={fileInput} type="file" accept=".xml,.txt,.gift,.json,.aiken,.rtf,.zip,text/*" hidden onchange={(e) => readFile(e.currentTarget.files[0])} />
    </div>
  {:else}
    <textarea
      class="textarea mono"
      rows="12"
      bind:value={text}
      oninput={() => ((filename = ''), (bytes = null))}
      data-autofocus={app.modalProps.paste || undefined}
      placeholder={'::Capital:: What is the capital of France? {=Paris ~London ~Berlin}\n\nThe sky is blue. {T}'}
      spellcheck="false"
    ></textarea>
  {/if}

  {#if parsed}
    {#if parsed.error}
      <div class="msg error"><TriangleAlert size={16} /> <span>{parsed.error}</span></div>
    {:else}
      {@const r = parsed.result}
      <div class="summary">
        <div class="msg {r.questions.length ? 'ok' : 'error'}">
          {#if r.questions.length}<CircleCheck size={16} />{:else}<TriangleAlert size={16} />{/if}
          <span>
            Found <strong>{r.questions.length}</strong> question{r.questions.length === 1 ? '' : 's'} ({r.format ?? FORMAT_MAP[effective].label}){counts.length ? ':' : '.'}
            {#each counts as [type, n], i}{i ? ', ' : ' '}{n} {TYPE_MAP[type]?.label.toLowerCase() ?? type}{/each}
            {#if r.quizzes}
              <br />This is a backup of {r.quizzes.length} quiz{r.quizzes.length === 1 ? '' : 'zes'}. Each will be added to your quiz list; your current quizzes are kept.
            {/if}
          </span>
        </div>
        {#if r.warnings.length}
          <div class="msg warn">
            <TriangleAlert size={16} />
            <ul>
              {#each r.warnings.slice(0, 20) as w}<li>{w}</li>{/each}
              {#if r.warnings.length > 20}<li>…and {r.warnings.length - 20} more</li>{/if}
            </ul>
          </div>
        {/if}
        {#if r.questions.length}
          <ol class="list">
            {#each r.questions.slice(0, 50) as q}
              <li><span class="badge">{TYPE_MAP[q.type]?.short}</span> {questionTitle(q)}</li>
            {/each}
            {#if r.questions.length > 50}<li class="hint">…and {r.questions.length - 50} more</li>{/if}
          </ol>
          {#if effective !== 'json' && !(mode !== 'new' && app.quiz.noReview)}
            <Switch
              bind:checked={review}
              onchange={saveReview}
              label="Mark as to review"
              description="Flag the questions until you have checked each one, useful for AI-generated questions. Mark them reviewed with Alt+R."
            />
          {/if}
        {/if}
      </div>
    {/if}
  {/if}

  {#snippet footer()}
    {#if app.quiz.questions.length && !parsed?.result?.quizzes}
      <div class="mode">
        <Segmented
          bind:value={mode}
          size="sm"
          label="Import mode"
          options={[
            { value: 'new', label: 'New quiz', title: 'Open the questions as a separate quiz; the current one is kept' },
            { value: 'append', label: 'Add to this quiz', title: 'Add the questions after the current ones' },
            { value: 'replace', label: 'Replace', title: 'Replace the questions of the current quiz (undo with Ctrl+Z)' },
          ]}
        />
      </div>
    {/if}
    <button class="btn" onclick={closeModal}>Cancel</button>
    <button class="btn btn-primary" disabled={!parsed?.result?.questions.length} onclick={doImport}>
      Import {parsed?.result?.questions.length || ''} question{parsed?.result?.questions.length === 1 ? '' : 's'}
    </button>
  {/snippet}
</Modal>

<style>
  .row {
    display: flex;
    gap: 12px;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
  }
  .fmt {
    min-width: 260px;
  }
  .drop {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 32px 20px;
    border: 2px dashed var(--border-strong);
    border-radius: var(--radius-lg);
    color: var(--text-2);
    text-align: center;
    transition: border-color 0.12s, background 0.12s;
  }
  .drop.dragging {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .drop :global(svg) {
    color: var(--text-3);
  }
  .drop .btn {
    margin-top: 6px;
  }
  .summary {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .msg {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    padding: 10px 12px;
    border-radius: var(--radius);
    font-size: 13px;
  }
  .msg :global(svg) {
    flex: none;
    margin-top: 2px;
  }
  .msg.ok {
    background: var(--success-soft);
    color: var(--success);
  }
  .msg.ok span {
    color: var(--text);
  }
  .msg.error {
    background: var(--danger-soft);
    color: var(--danger);
  }
  .msg.warn {
    background: var(--warning-soft);
    color: var(--warning);
  }
  .msg ul {
    margin: 0;
    padding-left: 16px;
    color: var(--text-2);
  }
  .list {
    margin: 0;
    padding: 8px 8px 8px 34px;
    max-height: 200px;
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    font-size: 13px;
  }
  .list li {
    padding: 2px 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .mode {
    margin-right: auto;
  }
</style>
