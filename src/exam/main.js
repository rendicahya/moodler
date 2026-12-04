// The page students take an exam on, inside Aegis (see ExamApp.svelte).
import { mount } from 'svelte';
import ExamApp from './ExamApp.svelte';

mount(ExamApp, { target: document.getElementById('exam') });
