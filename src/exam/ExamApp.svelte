<script>
  // The students' exam page. Aegis opens it from the encrypted QR code, signs the student in with Google and hands
  // over who they are and which phone this is (window.__aegis). Answers are saved as they are given, and kept on the
  // phone while there is no connection; the answer key never comes here, the teacher's Moodler marks the answers.
  import { onMount } from 'svelte';
  import * as cloud from '../lib/examcloud.js';
  import { studentOrder, stopEntry, DEFAULT_MAX_VIOLATIONS, STUDENT_DOMAIN, isStudentEmail } from '../lib/examshared.js';
  import { sanitizeHtml } from '../lib/sanitize.js';
  import { examKeyHash } from '../lib/qrcrypt.js';

  const examId = decodeURIComponent(location.hash.slice(1));

  let phase = $state('wait'); // wait, error, intro, run, done
  let message = $state('Menghubungkan…');
  let busy = $state(false);
  let exam = $state(null);
  let user = $state(null);
  let attempt = $state(null);
  let items = $state([]);
  let at = $state(0);
  let answers = $state({});
  let unsent = $state(0);
  let saveError = $state('');
  let online = $state(navigator.onLine);
  let now = $state(Date.now());
  let overview = $state(false);
  let confirming = $state(false);
  let doneReason = $state('');
  let allSent = $state(false);
  let preview = $state(false);
  let bridge = null;
  let offset = 0;
  const timers = {};

  const questions = $derived(items.filter((i) => i.kind !== 'desc'));
  const item = $derived(items[at]);
  const numberOf = (it) => questions.indexOf(it) + 1;
  const answered = (it) => {
    const v = answers[it.id];
    return Array.isArray(v) ? v.length > 0 : !!String(v ?? '').trim();
  };
  const answeredCount = $derived(questions.filter(answered).length);
  const deadline = $derived(attempt?.startedAt && exam ? attempt.startedAt + exam.duration * 1000 : Infinity);
  const remaining = $derived(Math.max(0, deadline - (now + offset)));

  function clock(msLeft) {
    const s = Math.ceil(msLeft / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
  }

  /** Tells Aegis how things stand, so it can warn before leaving while answers are still on the phone. */
  function tellAegis() {
    const state = phase === 'done' ? (allSent ? 'sent' : 'pending') : phase === 'run' ? (unsent ? 'pending' : 'running') : phase;
    try {
      window.AegisBridge?.postMessage(JSON.stringify({ state }));
    } catch {
      // Outside Aegis there is no bridge.
    }
  }
  $effect(() => {
    void [phase, unsent, allSent];
    tellAegis();
  });
  window.aegisState = () => (phase === 'run' ? (unsent ? 'pending' : 'running') : phase === 'done' ? (allSent ? 'sent' : 'pending') : phase);

  // Aegis reports each violation, and stops the exam at the teacher's limit (it then covers the page, which stays
  // to send the answers). Its calls can come before the attempt is loaded, so they wait for it.
  const STOPPED = 'Ujian dihentikan karena batas pelanggaran tercapai.';
  let listening = false;
  const queued = [];
  function violation(reason) {
    if (phase === 'run' && !preview) cloud.reportViolation(examId, user.uid, reason).catch(() => {});
  }
  function stop(reason) {
    if (phase === 'run' && !preview) finished(STOPPED, false, reason);
  }
  window.aegisViolation = (reason) => (listening ? violation(reason) : queued.push([violation, reason]));
  window.aegisStopped = (reason) => (listening ? stop(reason) : queued.push([stop, reason]));
  function listen() {
    listening = true;
    for (const [handle, reason] of queued.splice(0)) handle(reason);
  }
  const limit = $derived(bridge?.maxViolations ?? exam?.maxViolations ?? DEFAULT_MAX_VIOLATIONS);

  function fail(text) {
    phase = 'error';
    message = text;
  }

  function waitForAegis(timeout = 20000) {
    if (window.__aegis) return Promise.resolve(window.__aegis);
    return new Promise((resolve) => {
      const done = () => resolve(window.__aegis ?? null);
      window.addEventListener('aegis-ready', done, { once: true });
      setTimeout(done, timeout);
    });
  }

  const errorText = (e) => {
    const code = String(e?.code ?? '');
    if (code.includes('unavailable') || code.includes('network')) return 'Tidak ada koneksi internet. Periksa koneksi lalu muat ulang.';
    if (code.includes('permission-denied')) return 'Akses ditolak.';
    return e?.message || 'Terjadi kesalahan. Muat ulang halaman.';
  };

  async function start() {
    if (!examId) return fail('Alamat ujian tidak lengkap. Pindai ulang QR code dari pengawas.');
    // In an ordinary browser, the exam's teacher (or an account allowed exams) gets a look at it instead.
    bridge = await waitForAegis(2500);
    if (!bridge?.deviceId && (await startPreview())) return;
    if (!bridge?.deviceId) bridge = await waitForAegis(17500);
    if (!bridge?.deviceId) return fail('Ujian ini hanya bisa dikerjakan melalui aplikasi Aegis. Pindai QR code dari pengawas dengan Aegis.');
    try {
      message = 'Masuk…';
      // Aegis reopening an exam after it was closed has no new sign-in: the page is still signed in from before.
      user = bridge.idToken ? await cloud.signInWithGoogleToken(bridge.idToken, bridge.email) : await cloud.signedInStudent();
      if (!user) return fail('Sesi masuk sudah tidak berlaku. Panggil pengawas untuk keluar dari Aegis, lalu pindai ulang QR code.');
      message = 'Membuka ujian…';
      exam = await cloud.getExam(examId);
      if (!exam) return fail('Ujian tidak ditemukan. Mungkin sudah dihapus oleh pengajar.');
      // Aegis shows the page's title in its top bar.
      document.title = exam.title;
      attempt = await cloud.getMyAttempt(examId, user.uid);
      if (attempt) return resume();
      if (exam.ended) return fail('Ujian ini sudah berakhir.');
      if (!exam.joining) return fail('Ujian belum dibuka atau pendaftaran sudah ditutup. Tanyakan kepada pengawas.');
      // Only students' campus accounts (and the teachers', to try the exam).
      if (!isStudentEmail(user.email) && !(await cloud.canPreview(exam, user.uid))) return fail(`Akun ${user.email} tidak bisa dipakai untuk ujian. Gunakan akun @${STUDENT_DOMAIN}: keluar dari Aegis, lalu masuk dengan akun kampus Anda.`);
      if (exam.restricted && !(await cloud.isListed(examId, user.email))) return fail(`Akun ${user.email} tidak terdaftar di kelas ini. Keluar, lalu masuk dengan akun kampus Anda.`);
      // The key comes with the QR code; an old code (or an old Aegis, which doesn't pass it on) can't start the exam.
      if (!bridge.examKey || !exam.keyHash || (await examKeyHash(bridge.examKey)) !== exam.keyHash) return fail('QR code ini sudah tidak berlaku, atau aplikasi Aegis perlu diperbarui. Keluar, lalu pindai QR code yang sedang ditampilkan pengawas.');
      phase = 'intro';
    } catch (e) {
      fail(errorText(e));
    }
  }

  /** The teacher's look at the exam: the questions in their own order, nothing saved. False when not allowed. */
  async function startPreview() {
    try {
      const me = await cloud.signedInStudent();
      if (!me) return false;
      const e = await cloud.getExam(examId);
      if (!e || !(await cloud.canPreview(e, me.uid))) return false;
      preview = true;
      user = me;
      exam = e;
      document.title = `Pratinjau: ${e.title}`;
      message = 'Memuat soal…';
      items = await cloud.loadItems(examId, e.parts);
      phase = 'run';
      return true;
    } catch (e) {
      if (preview) fail(errorText(e));
      return preview;
    }
  }

  async function join() {
    busy = true;
    try {
      attempt = await cloud.joinExam(examId, user, bridge.deviceId, String(bridge.platform ?? 'android'), bridge.examKey);
      offset = attempt.startedAt - Date.now();
      try {
        localStorage.setItem(`exam-offset-${examId}`, String(offset));
      } catch {
        // Only a better clock is lost.
      }
      await resume();
    } catch (e) {
      const code = String(e?.code ?? '');
      if (code.includes('permission-denied')) {
        const fresh = await cloud.getExam(examId).catch(() => exam);
        if (fresh?.ended || !fresh?.joining) fail('Pendaftaran ujian sudah ditutup. Tanyakan kepada pengawas.');
        else fail('HP ini sudah dipakai oleh mahasiswa lain untuk ujian ini. Setiap HP hanya bisa dipakai oleh satu mahasiswa.');
      } else fail(errorText(e));
    } finally {
      busy = false;
    }
  }

  async function resume() {
    offset = Number(localStorage.getItem(`exam-offset-${examId}`)) || offset;
    now = Date.now();
    answers = { ...(attempt.answers ?? {}) };
    if (attempt.submitted || exam.ended) {
      const done = finished(stopEntry(attempt) ? STOPPED : attempt.submitted ? 'Anda sudah menyelesaikan ujian ini.' : 'Ujian telah diakhiri oleh pengawas.', true);
      listen();
      return done;
    }
    message = 'Memuat soal…';
    const all = await cloud.loadItems(examId, exam.parts);
    items = studentOrder(all, `${examId}/${user.uid}`, exam);
    at = Math.min(Number(sessionStorage.getItem(`exam-at-${examId}`)) || 0, items.length - 1);
    phase = 'run';
    listen();
    cloud.watchExamForStudent(examId, (e) => {
      exam = e;
      if (e.ended && phase === 'run') finished('Ujian telah diakhiri oleh pengawas.', true);
    });
  }

  function track(promise) {
    unsent++;
    promise
      .then(() => (saveError = ''))
      .catch((e) => {
        saveError = String(e?.code ?? '').includes('permission-denied') ? 'Jawaban terakhir tidak diterima: waktu ujian sudah habis.' : 'Jawaban belum tersimpan di server. Periksa koneksi.';
      })
      .finally(() => unsent--);
  }

  function save(id) {
    clearTimeout(timers[id]);
    delete timers[id];
    if (phase !== 'run' || preview) return;
    track(cloud.saveAnswer(examId, user.uid, id, $state.snapshot(answers[id]) ?? ''));
  }

  function pick(it, i) {
    if (phase !== 'run') return;
    const v = answers[it.id] ?? [];
    answers[it.id] = it.multi ? (v.includes(i) ? v.filter((x) => x !== i) : [...v, i]) : [i];
    save(it.id);
  }

  function type(it, text) {
    answers[it.id] = text;
    clearTimeout(timers[it.id]);
    timers[it.id] = setTimeout(() => save(it.id), 800);
  }

  function go(n) {
    for (const id of Object.keys(timers)) save(id);
    at = Math.max(0, Math.min(items.length - 1, n));
    overview = false;
    try {
      sessionStorage.setItem(`exam-at-${examId}`, String(at));
    } catch {
      // The page opens at the first question instead.
    }
    window.scrollTo(0, 0);
  }

  /** Ends the exam on this page. `stopReason`: Aegis stopped it at the violation limit. */
  async function finished(reason, already = false, stopReason = null) {
    for (const id of Object.keys(timers)) save(id);
    phase = 'done';
    doneReason = reason;
    confirming = false;
    if (!already) track(stopReason == null ? cloud.finishAttempt(examId, user.uid) : cloud.stopAttempt(examId, user.uid, stopReason));
    await cloud.allSent().catch(() => {});
    allSent = true;
  }

  onMount(() => {
    start();
    const tick = setInterval(() => {
      now = Date.now();
      if (phase === 'run' && remaining <= 0) finished('Waktu ujian sudah habis. Jawaban Anda dikirim otomatis.');
    }, 1000);
    const up = () => (online = true);
    const down = () => (online = false);
    addEventListener('online', up);
    addEventListener('offline', down);
    const leave = (e) => {
      if (unsent) e.preventDefault();
    };
    addEventListener('beforeunload', leave);
    return () => {
      clearInterval(tick);
      removeEventListener('online', up);
      removeEventListener('offline', down);
      removeEventListener('beforeunload', leave);
    };
  });

  const letter = (n) => String.fromCharCode(65 + n);
</script>

<div class="page">
  {#if phase === 'wait'}
    <div class="center"><div class="spinner"></div><p>{message}</p></div>
  {:else if phase === 'error'}
    <div class="center card">
      <h1>Tidak bisa membuka ujian</h1>
      <p>{message}</p>
      <button class="btn" onclick={() => location.reload()}>Coba lagi</button>
    </div>
  {:else if phase === 'intro'}
    <div class="center card">
      <h1>{exam.title}</h1>
      <dl>
        <dt>Nama</dt><dd>{user.displayName || '-'}</dd>
        <dt>Akun</dt><dd>{user.email}</dd>
        <dt>Jumlah soal</dt><dd>{exam.count}</dd>
        <dt>Waktu</dt><dd>{Math.round(exam.duration / 60)} menit</dd>
      </dl>
      <p class="note">{limit > 0 ? `Ujian dihentikan otomatis setelah ${limit} pelanggaran (misalnya keluar dari aplikasi). ` : ''}Waktu mulai berjalan saat Anda menekan Mulai. HP ini hanya bisa dipakai oleh satu mahasiswa untuk ujian ini. Jika nama atau akun di atas bukan milik Anda, keluar dari Aegis dan pindai ulang.</p>
      <button class="btn primary big" disabled={busy} onclick={join}>{busy ? 'Memulai…' : 'Mulai ujian'}</button>
    </div>
  {:else if phase === 'run' && item}
    <header>
      <div class="title">{exam.title}</div>
      <div class="status">
        {#if preview}
          <span class="sync">Pratinjau</span>
        {:else}
          <span class="sync" class:off={!online || unsent} title={online ? (unsent ? 'Menyimpan…' : 'Semua jawaban tersimpan') : 'Tidak ada koneksi; jawaban disimpan di HP'}>
            {online ? (unsent ? 'Menyimpan…' : 'Tersimpan') : 'Offline'}
          </span>
          <span class="timer" class:low={remaining < 5 * 60_000}>{clock(remaining)}</span>
        {/if}
      </div>
    </header>
    {#if preview}
      <div class="alert">Pratinjau untuk pengajar: soal dalam urutan aslinya, jawaban tidak disimpan. Mahasiswa hanya bisa mengerjakan ujian melalui Aegis.</div>
    {/if}
    {#if saveError}<div class="alert">{saveError}</div>{/if}

    {#if overview}
      <main class="overview">
        <h2>Daftar soal</h2>
        <p>{answeredCount} dari {questions.length} soal sudah dijawab.</p>
        <div class="grid">
          {#each items as it, n}
            {#if it.kind !== 'desc'}
              <button class="cell" class:done={answered(it)} class:here={n === at} onclick={() => go(n)}>{numberOf(it)}</button>
            {/if}
          {/each}
        </div>
        <div class="row">
          <button class="btn" onclick={() => (overview = false)}>Kembali ke soal</button>
          {#if !preview}<button class="btn primary" onclick={() => (confirming = true)}>Selesai</button>{/if}
        </div>
      </main>
    {:else}
      <main>
        {#if item.kind === 'desc'}
          <div class="label">Bacaan</div>
        {:else}
          <div class="label">Soal {numberOf(item)} dari {questions.length}{item.multi ? ' · pilih satu atau lebih' : ''}</div>
        {/if}
        <div class="text">{@html sanitizeHtml(item.text)}</div>
        {#if item.kind === 'mc'}
          <div class="choices">
            {#each item.choices as c, n (c.i)}
              {@const on = (answers[item.id] ?? []).includes(c.i)}
              <button class="choice" class:on onclick={() => pick(item, c.i)} aria-pressed={on}>
                <span class="mark" class:square={item.multi}>{letter(n)}</span>
                <span class="ctext">{@html sanitizeHtml(c.text)}</span>
              </button>
            {/each}
          </div>
          {#if !item.multi && answered(item)}
            <button class="link" onclick={() => ((answers[item.id] = []), save(item.id))}>Hapus pilihan</button>
          {/if}
        {:else if item.kind === 'sa'}
          <input class="answer" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Ketik jawaban" value={answers[item.id] ?? ''} oninput={(e) => type(item, e.currentTarget.value)} onblur={() => timers[item.id] && save(item.id)} />
        {/if}
      </main>
    {/if}

    {#if !overview}
      <footer>
        <button class="btn" disabled={at === 0} onclick={() => go(at - 1)}>‹ Sebelumnya</button>
        <button class="btn" onclick={() => (overview = true)}>{answeredCount}/{questions.length}</button>
        {#if at < items.length - 1}
          <button class="btn primary" onclick={() => go(at + 1)}>Berikutnya ›</button>
        {:else}
          <button class="btn primary" onclick={() => (overview = true)}>Selesai ›</button>
        {/if}
      </footer>
    {/if}

    {#if confirming}
      <div class="backdrop">
        <div class="card dialog">
          <h2>Selesaikan ujian?</h2>
          <p>
            {#if answeredCount < questions.length}Masih ada <strong>{questions.length - answeredCount}</strong> soal yang belum dijawab.{/if}
            Setelah selesai, jawaban tidak bisa diubah lagi.
          </p>
          <div class="row">
            <button class="btn" onclick={() => (confirming = false)}>Batal</button>
            <button class="btn primary" onclick={() => finished('Terima kasih, ujian sudah selesai.')}>Ya, selesai</button>
          </div>
        </div>
      </div>
    {/if}
  {:else if phase === 'done'}
    <div class="center card">
      <h1>{doneReason}</h1>
      {#if allSent}
        <p class="ok">Semua jawaban sudah diterima server. Anda boleh keluar dari Aegis.</p>
      {:else}
        <div class="spinner"></div>
        <p>Mengirim jawaban… Jangan keluar dari Aegis sampai pesan ini berubah. {online ? '' : 'Menunggu koneksi internet.'}</p>
      {/if}
    </div>
  {/if}
</div>

<style>
  :global(html, body) {
    margin: 0;
    background: #f3f5fb;
    color: #1b1f2a;
    font: 16px/1.5 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
    -webkit-text-size-adjust: 100%;
  }
  :global(*) {
    box-sizing: border-box;
  }
  .page {
    min-height: 100vh;
    display: flex;
    flex-direction: column;
  }
  .center {
    margin: auto;
    padding: 24px;
    text-align: center;
    max-width: 480px;
  }
  .card {
    background: #fff;
    border-radius: 14px;
    box-shadow: 0 2px 10px rgb(0 0 0 / 8%);
  }
  .center.card {
    margin: auto 16px;
    align-self: center;
  }
  h1 {
    font-size: 20px;
    margin: 0 0 12px;
  }
  h2 {
    font-size: 18px;
    margin: 0 0 8px;
  }
  dl {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 6px 12px;
    text-align: left;
    margin: 16px 0;
  }
  dt {
    color: #5b6275;
  }
  dd {
    margin: 0;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .note {
    font-size: 14px;
    color: #5b6275;
    text-align: left;
  }
  .ok {
    color: #12703b;
    font-weight: 600;
  }
  .btn {
    font: inherit;
    border: 1px solid #c9cfdd;
    background: #fff;
    color: inherit;
    border-radius: 10px;
    padding: 10px 14px;
    min-height: 44px;
  }
  .btn.primary {
    background: #1f3a93;
    border-color: #1f3a93;
    color: #fff;
  }
  .btn.big {
    width: 100%;
    font-weight: 600;
  }
  .btn:disabled {
    opacity: 0.5;
  }
  header {
    position: sticky;
    top: 0;
    z-index: 2;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 14px;
    background: #1f3a93;
    color: #fff;
  }
  .title {
    flex: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-weight: 600;
  }
  .status {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 14px;
  }
  .sync {
    opacity: 0.85;
  }
  .sync.off {
    color: #ffd27a;
    opacity: 1;
  }
  .timer {
    font-variant-numeric: tabular-nums;
    font-weight: 700;
    font-size: 17px;
  }
  .timer.low {
    color: #ffb3b3;
  }
  .alert {
    background: #fff3cd;
    color: #6b4e00;
    padding: 8px 14px;
    font-size: 14px;
  }
  main {
    flex: 1;
    padding: 16px 14px 96px;
    max-width: 760px;
    width: 100%;
    margin: 0 auto;
  }
  .label {
    font-size: 14px;
    color: #5b6275;
    margin-bottom: 8px;
  }
  .text {
    overflow-wrap: anywhere;
  }
  .text :global(img),
  .ctext :global(img) {
    max-width: 100%;
    height: auto;
  }
  .text :global(pre) {
    overflow-x: auto;
    background: #f6f7fa;
    padding: 10px;
    border-radius: 8px;
    font-size: 14px;
  }
  .text :global(table) {
    display: block;
    overflow-x: auto;
    border-collapse: collapse;
  }
  .text :global(td),
  .text :global(th) {
    border: 1px solid #d5d9e4;
    padding: 4px 8px;
  }
  .choices {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-top: 16px;
  }
  .choice {
    font: inherit;
    color: inherit;
    text-align: left;
    display: flex;
    gap: 12px;
    align-items: flex-start;
    padding: 12px;
    border: 2px solid #d5d9e4;
    background: #fff;
    border-radius: 12px;
  }
  .choice.on {
    border-color: #1f3a93;
    background: #eaf0ff;
  }
  .mark {
    flex: none;
    width: 30px;
    height: 30px;
    border-radius: 50%;
    border: 2px solid #9aa3b8;
    display: grid;
    place-items: center;
    font-weight: 700;
    font-size: 14px;
  }
  .mark.square {
    border-radius: 7px;
  }
  .choice.on .mark {
    background: #1f3a93;
    border-color: #1f3a93;
    color: #fff;
  }
  .ctext {
    padding-top: 3px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .ctext :global(p) {
    margin: 0;
  }
  .link {
    font: inherit;
    font-size: 14px;
    background: none;
    border: 0;
    color: #1f3a93;
    padding: 10px 0;
  }
  .answer {
    font: inherit;
    width: 100%;
    margin-top: 16px;
    padding: 12px;
    border: 2px solid #c9cfdd;
    border-radius: 10px;
  }
  .answer:focus {
    outline: none;
    border-color: #1f3a93;
  }
  footer {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    display: flex;
    gap: 8px;
    padding: 10px 14px;
    background: #fff;
    box-shadow: 0 -2px 8px rgb(0 0 0 / 8%);
  }
  footer .btn {
    flex: 1;
  }
  .overview .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(48px, 1fr));
    gap: 8px;
    margin: 16px 0;
  }
  .cell {
    font: inherit;
    font-weight: 600;
    height: 48px;
    border: 2px solid #d5d9e4;
    background: #fff;
    border-radius: 10px;
    color: inherit;
  }
  .cell.done {
    background: #1f3a93;
    border-color: #1f3a93;
    color: #fff;
  }
  .cell.here {
    outline: 3px solid #f2a900;
  }
  .row {
    display: flex;
    gap: 8px;
    justify-content: flex-end;
  }
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 5;
    background: rgb(0 0 0 / 45%);
    display: grid;
    place-items: center;
    padding: 16px;
  }
  .dialog {
    padding: 20px;
    max-width: 420px;
  }
  .spinner {
    width: 36px;
    height: 36px;
    margin: 0 auto 12px;
    border: 4px solid #d5d9e4;
    border-top-color: #1f3a93;
    border-radius: 50%;
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
