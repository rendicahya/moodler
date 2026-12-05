<script>
  // Exams that students take in Aegis: classes (lists of students), exam sessions made from a quiz, the encrypted QR
  // code that starts one, and who has answered with their marks, live.
  import { onMount, tick } from 'svelte';
  import { renderSVG } from 'uqr';
  import { QrCode, Plus, Users, ClipboardList, Trash2, FileDown, Play, Pause, Square, Maximize, X, RotateCcw, LogIn, Upload, TriangleAlert } from '@lucide/svelte';
  import Modal from '../ui/Modal.svelte';
  import Switch from '../ui/Switch.svelte';
  import { app, library, closeModal, notify, ask, loadAllQuizzes } from '../../lib/store.svelte.js';
  import { watchUser, signIn, cloudErrorMessage } from '../../lib/cloud.js';
  import { examAccess, checkExamAccess } from '../../lib/examaccess.svelte.js';
  import * as cloud from '../../lib/examcloud.js';
  import { buildExam, parseRoster, resultRows, resultSheets, STATUS_TEXT, EXAM_TYPES, DEFAULT_MAX_VIOLATIONS, MAX_VIOLATIONS_LIMIT } from '../../lib/examsession.js';
  import { STUDENT_DOMAIN } from '../../lib/examshared.js';

  const violationLimitText = (m) => (m ? `stops at ${m} violation${m === 1 ? '' : 's'}` : 'no violation limit');
  import { encryptForAegis, quitPasswordProof, QUIT_PASSWORD_MIN } from '../../lib/qrcrypt.js';
  import { writeXlsx, readXlsx } from '../../lib/xlsx.js';
  import { downloadBlob, slugify } from '../../lib/download.js';
  import { TYPE_MAP } from '../../lib/model.js';

  let ready = $state(false);
  let user = $state(null);
  let tab = $state('exams');
  let exams = $state(null);
  let classes = $state(null);
  // What the right side shows: { kind: 'new' } | { kind: 'exam', id } | { kind: 'class', id } (id null: a new class).
  let view = $state(null);
  let busy = $state('');
  let error = $state('');

  async function run(label, fn) {
    busy = label;
    error = '';
    try {
      return await fn();
    } catch (e) {
      error = cloudErrorMessage(e);
    } finally {
      busy = '';
    }
  }

  async function refresh() {
    if (!user) return;
    const [e, c] = await Promise.all([cloud.listExams(user.uid), cloud.listClasses(user.uid)]);
    exams = e;
    classes = c;
  }

  onMount(() => {
    let stop = () => {};
    let alive = true;
    watchUser(async (u) => {
      await checkExamAccess(u);
      user = u;
      ready = true;
      if (u && examAccess.allowed) await run('Loading', refresh);
    })
      .then((s) => (alive ? (stop = s) : s()))
      .catch((e) => {
        ready = true;
        error = cloudErrorMessage(e);
      });
    return () => {
      alive = false;
      stop();
      stopWatching();
    };
  });

  const when = (t) => (t ? new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
  const examState = (e) => (e.ended ? 'Ended' : e.joining ? 'Open' : e.opened ? 'Joining closed' : 'Ready');
  const stateClass = (e) => (e.ended ? '' : e.joining ? 'success' : e.opened ? 'warning' : 'accent');

  // ---------------------------------------------------------------- new exam

  let quizzes = $state([]);
  let form = $state(null);
  const chosenQuiz = $derived(quizzes.find((q) => q.id === form?.quizId)?.quiz ?? null);
  const built = $derived(chosenQuiz ? buildExam(chosenQuiz.questions) : null);
  const chosenClass = $derived(classes?.find((c) => c.id === form?.classId) ?? null);
  const counts = $derived.by(() => {
    if (!built) return null;
    const keys = Object.values(built.key);
    return { mc: keys.filter((k) => k.kind === 'mc').length, sa: keys.filter((k) => k.kind === 'sa').length, points: keys.reduce((s, k) => s + k.grade, 0) };
  });
  const skippedTypes = $derived.by(() => {
    const byType = {};
    for (const s of built?.skipped ?? []) {
      const label = s.reason === 'hidden' ? 'hidden' : (TYPE_MAP[s.q.type]?.label ?? s.q.type);
      byType[label] = (byType[label] ?? 0) + 1;
    }
    return Object.entries(byType);
  });

  async function newExam() {
    const all = await loadAllQuizzes();
    quizzes = all.map((x) => (x.id === library.activeId ? { ...x, quiz: app.quiz, name: app.quiz.name || x.name } : x));
    const active = quizzes.find((q) => q.id === library.activeId) ?? quizzes[0];
    form = { title: active?.name ?? '', quizId: active?.id ?? null, classId: '', restricted: true, minutes: 60, shuffleQuestions: true, shuffleAnswers: true, password: '', maxViolations: DEFAULT_MAX_VIOLATIONS };
    view = { kind: 'new' };
  }

  async function create() {
    if (!built || !counts || !(counts.mc + counts.sa)) return;
    const minutes = Math.round(Number(form.minutes));
    if (!(minutes > 0 && minutes <= 24 * 60)) return (error = 'Enter a time limit between 1 and 1440 minutes.');
    if (form.password.length < QUIT_PASSWORD_MIN) return (error = `The supervisor password needs at least ${QUIT_PASSWORD_MIN} characters.`);
    const maxViolations = Number(form.maxViolations);
    if (!(Number.isInteger(maxViolations) && maxViolations >= 0 && maxViolations <= MAX_VIOLATIONS_LIMIT)) return (error = `Enter a violation limit between 0 and ${MAX_VIOLATIONS_LIMIT}.`);
    const roster = chosenClass && form.restricted && chosenClass.students.length ? chosenClass.students : null;
    const id = await run('Creating the exam', async () =>
      cloud.createExam(
        user.uid,
        {
          title: form.title.trim() || chosenQuiz.name || 'Exam',
          quiz: chosenQuiz.name || '',
          className: chosenClass?.name ?? '',
          classId: chosenClass?.id ?? null,
          duration: minutes * 60,
          shuffleQuestions: form.shuffleQuestions,
          shuffleAnswers: form.shuffleAnswers,
          maxViolations,
          quit: await quitPasswordProof(form.password),
        },
        built,
        roster
      )
    );
    if (!id) return;
    await run('Loading', refresh);
    openExam(id);
  }

  // ---------------------------------------------------------------- one exam, live

  let exam = $state(null);
  let attempts = $state([]);
  let roster = $state([]);
  let key = $state({});
  let quit = null;
  let examKey = null;
  let now = $state(Date.now());
  let stops = [];
  const rows = $derived(exam ? resultRows(exam, key, attempts, roster, now) : []);
  const summary = $derived.by(() => {
    const started = rows.filter((r) => r.attempt);
    const finished = rows.filter((r) => r.status === 'submitted' || r.status === 'time-up' || r.status === 'stopped');
    const avg = finished.length ? finished.reduce((s, r) => s + r.percent, 0) / finished.length : null;
    return { started: started.length, working: rows.filter((r) => r.status === 'working').length, finished: finished.length, listed: roster.length, avg };
  });

  function stopWatching() {
    for (const s of stops) s();
    stops = [];
  }

  async function openExam(id) {
    stopWatching();
    view = { kind: 'exam', id };
    exam = exams?.find((e) => e.id === id) ?? null;
    attempts = [];
    roster = [];
    key = {};
    await run('Loading', async () => {
      const [priv, r] = await Promise.all([cloud.getExamPrivate(id), cloud.getExamRoster(id)]);
      key = priv.key ?? {};
      quit = priv.quit ?? null;
      examKey = priv.examKey ?? null;
      roster = r;
      const onError = (e) => (error = cloudErrorMessage(e));
      stops.push(await cloud.watchExam(id, (e) => ((exam = e), (exams = exams?.map((x) => (x.id === id ? e : x)))), onError));
      stops.push(await cloud.watchAttempts(id, (a) => (attempts = a), onError));
      const timer = setInterval(() => (now = Date.now()), 5000);
      stops.push(() => clearInterval(timer));
    });
  }

  const setJoining = (on) => run(on ? 'Opening' : 'Closing', () => cloud.updateExam(exam.id, { joining: on }));

  async function endExam() {
    const ok = await ask({
      title: 'End the exam?',
      message: `Students still working (${summary.working}) can't change their answers any more, and nobody else can start. Their answers so far are kept.`,
      confirmLabel: 'End exam',
      danger: true,
    });
    if (ok) await run('Ending', () => cloud.updateExam(exam.id, { joining: false, ended: true }));
  }

  async function removeExam() {
    const ok = await ask({
      title: 'Delete the exam?',
      message: `“${exam.title}” and every student's answers in it are deleted for good. Download the results first if you need them.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    stopWatching();
    await run('Deleting', () => cloud.deleteExam(exam.id));
    view = null;
    exam = null;
    await run('Loading', refresh);
  }

  async function allowAgain(row) {
    const ok = await ask({
      title: 'Let this student start again?',
      message: `${row.name || row.email}'s answers are deleted, and they can start the exam from the beginning, on any phone, while joining is open.`,
      confirmLabel: 'Start again',
      danger: true,
    });
    if (ok) await run('Resetting', () => cloud.resetAttempt(exam.id, row.attempt));
  }

  function download() {
    const bytes = writeXlsx(resultSheets(rows, key));
    const name = `${slugify(exam.title)}-results.xlsx`;
    downloadBlob(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
    notify(`Downloaded ${name}.`, 'success');
  }

  // ---------------------------------------------------------------- the QR code

  let qr = $state(null);
  let overlay = $state(null);

  async function showQr() {
    if (!exam.joining && !exam.ended) await setJoining(true);
    const url = new URL(`exam.html#${exam.id}`, location.href).href;
    // Kept short, so the code is less dense: the page shows the title, and Aegis knows a Moodler exam by its address.
    if (!quit) return (error = 'This exam has no supervisor password. Make a new exam.');
    // k: the exam key, without which the exam can't be started. Exams made before there were keys get one now.
    if (!examKey) examKey = await run('Preparing the QR code', () => cloud.addExamKey(exam.id));
    if (!examKey) return;
    // m: the violation limit, left out at Aegis's default (and for exams made before there was one).
    const m = exam.maxViolations ?? DEFAULT_MAX_VIOLATIONS;
    // d: only students' campus accounts, which Aegis checks when they sign in (and the rules when they start), and
    // the teacher's own account, to try the exam. Aegis shows students only the domain.
    const d = [STUDENT_DOMAIN, ...(user?.email ? [user.email.toLowerCase()] : [])];
    const text = await encryptForAegis({ v: 2, u: url, p: quit, k: examKey, d, ...(m === DEFAULT_MAX_VIOLATIONS ? {} : { m }) });
    qr = renderSVG(text, { ecc: 'L', border: 2, pixelSize: 10 });
    // On the projector, show nothing but the code: full screen, and the tab named after the exam.
    savedTitle = document.title;
    document.title = exam.title;
    document.documentElement.requestFullscreen?.().catch(() => {});
    await tick();
    overlay?.focus();
  }

  let savedTitle = '';

  function closeQr() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (savedTitle) document.title = savedTitle;
    qr = null;
  }

  // ---------------------------------------------------------------- classes

  let cls = $state(null);
  let pasted = $state('');
  let fileInput = $state(null);
  const parsed = $derived(cls ? parseRoster(pasted) : null);

  function openClass(c) {
    stopWatching();
    view = { kind: 'class', id: c?.id ?? null };
    cls = { id: c?.id ?? null, name: c?.name ?? '' };
    pasted = (c?.students ?? []).map((s) => [s.nim, s.name, s.email].join('\t')).join('\n');
  }

  async function readFile(e) {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = '';
    if (!file) return;
    try {
      if (/\.xlsx$/i.test(file.name)) pasted = readXlsx(new Uint8Array(await file.arrayBuffer())).map((r) => r.join('\t')).join('\n');
      else pasted = await file.text();
    } catch {
      notify("That file couldn't be read. Use an Excel workbook (.xlsx) or a CSV file.", 'error');
    }
  }

  async function saveClassForm() {
    if (!cls.name.trim()) return (error = 'Give the class a name.');
    const id = await run('Saving', () => cloud.saveClass(user.uid, { id: cls.id, name: cls.name.trim(), students: parsed.students }));
    if (!id) return;
    await run('Loading', refresh);
    notify(`Saved ${cls.name.trim()} with ${parsed.students.length} students.`, 'success');
    openClass(classes.find((c) => c.id === id));
  }

  async function removeClass() {
    const ok = await ask({ title: 'Delete the class?', message: `“${cls.name}” is deleted. Exams already made with it keep their list of students.`, confirmLabel: 'Delete', danger: true });
    if (!ok) return;
    await run('Deleting', () => cloud.deleteClass(user.uid, cls.id));
    view = null;
    cls = null;
    await run('Loading', refresh);
  }
</script>

<Modal title="Exams" subtitle="Students scan the QR code and answer on their phones" width="1100px" resizable="exams" onclose={closeModal}>
  {#if !ready}
    <p class="muted">Loading…</p>
  {:else if !user}
    <div class="signin">
      <p>Exams are kept in the cloud so that students' phones can reach them. Sign in with Google to create classes and exams.</p>
      <button class="btn btn-primary" disabled={!!busy} onclick={() => run('Signing in', signIn)}><LogIn size={16} /> Sign in with Google</button>
      {#if error}<p class="error">{error}</p>{/if}
    </div>
  {:else if !examAccess.allowed}
    <p class="muted">This feature isn't available for {user.email}.</p>
  {:else}
    <div class="layout">
      <aside>
        <div class="tabs" role="tablist">
          <button role="tab" class:active={tab === 'exams'} aria-selected={tab === 'exams'} onclick={() => (tab = 'exams')}><ClipboardList size={15} /> Exams</button>
          <button role="tab" class:active={tab === 'classes'} aria-selected={tab === 'classes'} onclick={() => (tab = 'classes')}><Users size={15} /> Classes</button>
        </div>
        {#if tab === 'exams'}
          <button class="btn btn-sm new" onclick={newExam}><Plus size={15} /> New exam</button>
          <ul>
            {#each exams ?? [] as e (e.id)}
              <li>
                <button class:current={view?.kind === 'exam' && view.id === e.id} onclick={() => openExam(e.id)}>
                  <span class="name">{e.title}</span>
                  <span class="meta"><span class="badge {stateClass(e)}">{examState(e)}</span> {e.className || ''} · {when(e.created)}</span>
                </button>
              </li>
            {:else}
              <li class="muted empty">{exams ? 'No exams yet.' : 'Loading…'}</li>
            {/each}
          </ul>
        {:else}
          <button class="btn btn-sm new" onclick={() => openClass(null)}><Plus size={15} /> New class</button>
          <ul>
            {#each classes ?? [] as c (c.id)}
              <li>
                <button class:current={view?.kind === 'class' && view.id === c.id} onclick={() => openClass(c)}>
                  <span class="name">{c.name}</span>
                  <span class="meta">{c.students.length} students</span>
                </button>
              </li>
            {:else}
              <li class="muted empty">{classes ? 'No classes yet.' : 'Loading…'}</li>
            {/each}
          </ul>
        {/if}
        <p class="who muted">Signed in as {user.email}</p>
      </aside>

      <section class="detail">
        {#if error}<p class="error">{error}</p>{/if}
        {#if busy}<p class="muted">{busy}…</p>{/if}

        {#if view?.kind === 'new' && form}
          <h3>New exam</h3>
          <div class="grid2">
            <div class="field">
              <label for="ex-title">Title *</label>
              <input id="ex-title" class="input" bind:value={form.title} placeholder="UTS Algoritma" />
            </div>
            <div class="field">
              <label for="ex-quiz">Questions from *</label>
              <select id="ex-quiz" class="select" bind:value={form.quizId}>
                {#each quizzes as q (q.id)}<option value={q.id}>{q.name} ({q.quiz.questions.length})</option>{/each}
              </select>
            </div>
            <div class="field">
              <label for="ex-class">Class</label>
              <select id="ex-class" class="select" bind:value={form.classId}>
                <option value="">No class: anyone with the QR code</option>
                {#each classes ?? [] as c (c.id)}<option value={c.id}>{c.name} ({c.students.length})</option>{/each}
              </select>
            </div>
            <div class="field">
              <label for="ex-min">Time limit (minutes) *</label>
              <input id="ex-min" class="input" type="number" min="1" max="1440" bind:value={form.minutes} />
            </div>
            <div class="field">
              <label for="ex-pw">Supervisor password * (at least {QUIT_PASSWORD_MIN} characters)</label>
              <input id="ex-pw" class="input" type="text" autocomplete="off" bind:value={form.password} placeholder="To leave Aegis or go on after a violation" />
            </div>
            <div class="field">
              <label for="ex-viol">Stop the exam at this many violations (0: never)</label>
              <input id="ex-viol" class="input" type="number" min="0" max={MAX_VIOLATIONS_LIMIT} bind:value={form.maxViolations} />
            </div>
          </div>
          <div class="switches">
            {#if chosenClass}
              <Switch bind:checked={form.restricted} label="Only students on the class list" description={`${chosenClass.students.length} students; others are refused`} />
            {/if}
            <Switch bind:checked={form.shuffleQuestions} label="Shuffle questions" description="Each student gets their own order; questions stay after their description" />
            <Switch bind:checked={form.shuffleAnswers} label="Shuffle answers" description="“All of the above” and the like keep their place" />
          </div>
          {#if counts}
            <p class="summary">
              {counts.mc} multiple choice and {counts.sa} short answer questions, {counts.points} points in all.
              {#if skippedTypes.length}
                <span class="warn"><TriangleAlert size={14} /> Left out: {skippedTypes.map(([t, n]) => `${n} ${t}`).join(', ')}. Exams in Aegis have {EXAM_TYPES.map((t) => TYPE_MAP[t]?.label.toLowerCase()).join(', ')} for now.</span>
              {/if}
            </p>
          {/if}
          <div class="actions">
            <button class="btn btn-primary" disabled={!!busy || !counts || !(counts.mc + counts.sa) || !form.title.trim() || form.password.length < QUIT_PASSWORD_MIN} onclick={create}><Plus size={16} /> Create exam</button>
          </div>
        {:else if view?.kind === 'exam' && exam}
          <div class="head">
            <div>
              <h3>{exam.title} <span class="badge {stateClass(exam)}">{examState(exam)}</span></h3>
              <p class="muted">{exam.count} questions · {Math.round(exam.duration / 60)} minutes{exam.className ? ` · ${exam.className}` : ''}{exam.restricted ? ' (class list only)' : ''} · {violationLimitText(exam.maxViolations ?? DEFAULT_MAX_VIOLATIONS)} · from {exam.quiz || 'a quiz'} · created {when(exam.created)}</p>
            </div>
          </div>
          <div class="actions left">
            {#if !exam.ended}
              <button class="btn btn-primary" disabled={!!busy} onclick={showQr}><QrCode size={16} /> {exam.joining ? 'Show QR code' : 'Open and show QR code'}</button>
              {#if exam.joining}
                <button class="btn" disabled={!!busy} onclick={() => setJoining(false)} title="Students who started keep working; nobody else can start"><Pause size={16} /> Close joining</button>
              {:else if exam.opened}
                <button class="btn" disabled={!!busy} onclick={() => setJoining(true)}><Play size={16} /> Reopen joining</button>
              {/if}
              <button class="btn" disabled={!!busy || !exam.opened} onclick={endExam}><Square size={16} /> End exam</button>
            {/if}
            <button class="btn" disabled={!rows.length} onclick={download}><FileDown size={16} /> Download results (.xlsx)</button>
            <button class="btn btn-ghost danger" disabled={!!busy} onclick={removeExam}><Trash2 size={16} /> Delete</button>
          </div>
          <div class="stats">
            <div><strong>{summary.started}</strong>{summary.listed ? ` / ${summary.listed}` : ''} started</div>
            <div><strong>{summary.working}</strong> working</div>
            <div><strong>{summary.finished}</strong> finished</div>
            <div><strong>{summary.avg == null ? '–' : summary.avg.toFixed(1)}</strong> average (0–100)</div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>#</th><th>NIM</th><th>Name</th><th>Status</th><th class="num">Answered</th><th class="num">Score</th><th class="num">0–100</th><th class="num">Violations</th><th></th></tr>
              </thead>
              <tbody>
                {#each rows as r, n (r.email || n)}
                  <tr class={r.status}>
                    <td>{n + 1}</td>
                    <td>{r.nim}</td>
                    <td><div>{r.name}</div><div class="muted small">{r.email}</div></td>
                    <td><span class="status {r.status}" title={r.stopped ? `Stopped by Aegis at the violation limit, ${new Date(r.stopped.t).toLocaleTimeString()}: ${r.stopped.r}` : undefined}>{STATUS_TEXT[r.status]}</span>{#if r.late}<span class="muted small"> late</span>{/if}</td>
                    <td class="num">{r.attempt ? `${r.answered}/${exam.count}` : ''}</td>
                    <td class="num">{r.attempt ? `${r.score}/${r.max}` : ''}</td>
                    <td class="num">{r.attempt ? r.percent : ''}</td>
                    <td class="num" title={r.violations.map((v) => `${new Date(v.t).toLocaleTimeString()} ${v.r}`).join('\n')}>
                      {#if r.violations.length}<span class="badge danger">{r.violations.length}</span>{/if}
                    </td>
                    <td>
                      {#if r.attempt && !exam.ended}
                        <button class="btn btn-ghost btn-icon btn-sm" title="Let this student start again (their answers are deleted)" aria-label="Let this student start again" onclick={() => allowAgain(r)}><RotateCcw size={15} /></button>
                      {/if}
                    </td>
                  </tr>
                {:else}
                  <tr><td colspan="9" class="muted empty">Nobody has started yet. Show the QR code and ask students to scan it with Aegis.</td></tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else if view?.kind === 'class' && cls}
          <h3>{cls.id ? 'Class' : 'New class'}</h3>
          <div class="field">
            <label for="cl-name">Name *</label>
            <input id="cl-name" class="input" bind:value={cls.name} placeholder="Algoritma A 2026" />
          </div>
          <div class="field">
            <div class="field-label">
              Students: paste from a spreadsheet, a row per student with NIM, name and Google account email
              <button class="btn btn-sm" onclick={() => fileInput.click()}><Upload size={14} /> From a file (.xlsx, .csv)</button>
              <input type="file" accept=".xlsx,.csv,.txt" hidden bind:this={fileInput} onchange={readFile} />
            </div>
            <textarea class="input mono roster" bind:value={pasted} placeholder={'215150200111001\tAndi Pratama\tandi@student.ub.ac.id'}></textarea>
          </div>
          <p class="summary">
            {parsed.students.length} students.
            {#if parsed.skipped}<span class="warn"><TriangleAlert size={14} /> {parsed.skipped} rows without an email address are left out: students sign in with Google, so each needs one.</span>{/if}
          </p>
          <div class="actions">
            {#if cls.id}<button class="btn btn-ghost danger" onclick={removeClass}><Trash2 size={16} /> Delete</button>{/if}
            <button class="btn btn-primary" disabled={!!busy || !cls.name.trim()} onclick={saveClassForm}>Save class</button>
          </div>
        {:else}
          <div class="intro muted">
            <QrCode size={40} />
            <p>Make a <strong>class</strong> with your students' Google accounts, then a <strong>new exam</strong> from one of your quizzes. Open it to show an encrypted QR code: students scan it with Aegis, sign in with Google and answer on their phones. Their marks appear here as they answer.</p>
          </div>
        {/if}
      </section>
    </div>
  {/if}
</Modal>

{#if qr && exam}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="qr-screen"
    role="dialog"
    aria-label="QR code"
    tabindex="0"
    bind:this={overlay}
    onkeydown={(e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeQr();
      }
    }}
  >
    <div class="qr-top">
      <h2>{exam.title}</h2>
      <div>
        <button class="btn" onclick={() => document.documentElement.requestFullscreen?.().catch(() => {})}><Maximize size={16} /> Full screen</button>
        <button class="btn" onclick={closeQr}><X size={16} /> Close</button>
      </div>
    </div>
    <div class="qr-code">{@html qr}</div>
    <p class="qr-help">Pindai dengan aplikasi <strong>Aegis</strong> · {summary.started}{summary.listed ? ` / ${summary.listed}` : ''} mahasiswa sudah mulai · waktu {Math.round(exam.duration / 60)} menit</p>
    {#if !exam.joining}<p class="qr-closed">Joining is closed: scanning this code won't let new students start.</p>{/if}
  </div>
{/if}

<style>
  .signin {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 12px;
    max-width: 520px;
  }
  .layout {
    display: grid;
    grid-template-columns: 260px 1fr;
    gap: 16px;
    min-height: 480px;
    height: 100%;
  }
  aside {
    display: flex;
    flex-direction: column;
    gap: 8px;
    border-right: 1px solid var(--border);
    padding-right: 12px;
    min-height: 0;
  }
  .tabs {
    display: flex;
    gap: 4px;
  }
  .tabs button {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 6px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: transparent;
    color: var(--text-2);
    font: inherit;
    cursor: pointer;
  }
  .tabs button.active {
    background: var(--accent-soft, rgba(79, 70, 229, 0.1));
    color: var(--text);
    border-color: var(--accent, #4f46e5);
  }
  .new {
    align-self: flex-start;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    overflow: auto;
    flex: 1;
  }
  li button {
    width: 100%;
    text-align: left;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 8px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    font: inherit;
    cursor: pointer;
  }
  li button:hover {
    background: var(--hover, rgba(0, 0, 0, 0.05));
  }
  li button.current {
    background: var(--accent-soft, rgba(79, 70, 229, 0.12));
  }
  .name {
    font-weight: 600;
  }
  .meta,
  .small {
    font-size: 12px;
    color: var(--text-3);
  }
  .empty {
    padding: 8px;
  }
  .who {
    font-size: 12px;
    margin: 0;
    overflow-wrap: anywhere;
  }
  .detail {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
    overflow: auto;
  }
  h3 {
    margin: 0;
    font-size: 16px;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .head p {
    margin: 4px 0 0;
  }
  .grid2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }
  .switches {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .summary {
    margin: 0;
    color: var(--text-2);
  }
  .warn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--warning, #b45309);
  }
  .error {
    color: var(--danger, #dc2626);
    margin: 0;
  }
  .actions {
    display: flex;
    gap: 8px;
    justify-content: flex-end;
    flex-wrap: wrap;
  }
  .actions.left {
    justify-content: flex-start;
  }
  .stats {
    display: flex;
    gap: 24px;
    color: var(--text-2);
  }
  .stats strong {
    font-size: 20px;
    color: var(--text);
    margin-right: 4px;
  }
  .table-wrap {
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: 8px;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  th,
  td {
    padding: 6px 8px;
    border-bottom: 1px solid var(--border);
    text-align: left;
    vertical-align: middle;
  }
  th {
    position: sticky;
    top: 0;
    background: var(--surface, #fff);
    color: var(--text-2);
    font-weight: 600;
  }
  .num {
    text-align: right;
    white-space: nowrap;
  }
  tr.not-started td {
    color: var(--text-3);
  }
  .status.working {
    color: var(--accent, #4f46e5);
    font-weight: 600;
  }
  .status.submitted {
    color: var(--success, #15803d);
    font-weight: 600;
  }
  .status.time-up {
    color: var(--warning, #b45309);
    font-weight: 600;
  }
  .status.stopped {
    color: var(--danger, #b91c1c);
    font-weight: 600;
  }
  .field-label {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .roster {
    width: 100%;
    min-height: 220px;
    resize: vertical;
    white-space: pre;
  }
  .intro {
    margin: auto;
    max-width: 460px;
    text-align: center;
  }
  .qr-screen {
    position: fixed;
    inset: 0;
    z-index: 1000;
    background: #fff;
    color: #111;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 16px 24px;
    gap: 8px;
    outline: none;
  }
  .qr-top {
    width: 100%;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .qr-top h2 {
    margin: 0;
    font-size: 28px;
  }
  .qr-top div {
    display: flex;
    gap: 8px;
  }
  .qr-code {
    flex: 1;
    min-height: 0;
    aspect-ratio: 1;
    max-width: 100%;
  }
  .qr-code :global(svg) {
    width: 100%;
    height: 100%;
    display: block;
  }
  .qr-help {
    font-size: 22px;
    margin: 0;
  }
  .qr-closed {
    margin: 0;
    color: #b45309;
    font-weight: 600;
  }
</style>
