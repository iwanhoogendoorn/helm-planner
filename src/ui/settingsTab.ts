/**
 * Settings: a left nav over grouped panels, the layout AWTY / Food Spot /
 * Watch, Read and Learn use. Each panel has an icon, a subtitle and a status
 * chip so its state is legible without reading every row; paths are picked
 * from a suggester rather than typed; lists are chips, not comma strings.
 *
 * NB: Obsidian's SettingTab base class owns `navEl` (the tab's sidebar entry).
 * Reusing that name for our section nav made Obsidian hoist it into the
 * sidebar on the first open after startup — hence `sectionNavEl`.
 */
import { Notice, PluginSettingTab, Setting, setIcon, TFile, type App, type Plugin, type TextComponent } from 'obsidian';
import { PathSuggest } from './fields';
import { API_BASE } from '../api/base';
import { setShown } from './dom';
import { DEFAULT_SETTINGS, type HelmSettings } from '../core/types';
import type { PeriodKind } from '../core/periods';
import { confirmModal } from './modals/confirm';
import { CALENDAR_SWATCHES, normaliseTag } from '../core/eventColor';

export const PERIOD_LABELS: Record<PeriodKind, string> = { year: 'Yearly', quarter: 'Quarterly', month: 'Monthly', week: 'Weekly' };

interface SetupData {
  plugins: { id: string; name: string; why: string; needed: boolean; status: 'enabled' | 'disabled' | 'missing' }[];
  places: { name: string; path: string; section: string; kind: 'folder' | 'note'; exists: boolean }[];
  templates: { kind: 'day' | PeriodKind; name: string; path: string | undefined; target: string; exists: boolean; source: string; section: string }[];
}

export interface SettingsHost extends Plugin {
  settings: HelmSettings;
  saveSettings(): Promise<void>;
  loadSettings(): Promise<void>;
  dailyConfig(): { folder: string; format: string; template: string };
  periodicConfigFor(kind: 'year' | 'quarter' | 'month' | 'week'): { folder: string; format: string; template: string };
  onSettingsChanged(): void;
  today(): string;
  /** A project's title, for the calendar colour list. */
  projectTitle?(id: string): string | undefined;
  /** Calendar feeds: how each one fared, and fetch them all again. */
  feedStatus?(id: string): { events: number; fetchedAt?: number; error?: string };
  refreshFeeds?(): Promise<void>;
  apiStatus(): { running: boolean; port?: number; host?: string; urls: string[]; error?: string; mobile?: boolean };
  apiUrlsFor(bind: HelmSettings['apiBind'], port: number): string[];
  restartApi(): Promise<void>;
  newApiToken(): string;
  templateInfo(kind: PeriodKind): Promise<{ source: 'custom' | 'periodic-notes' | 'built-in'; path?: string; exists: boolean }>;
  templateTargetPath(kind: PeriodKind): string;
  writeTemplate(kind: PeriodKind, replace: boolean): Promise<'created' | 'replaced' | 'skipped'>;
  createCurrentPeriodicNotes(): Promise<string[]>;
  excalidrawFolderPath(): string | undefined;
  pluginStatus(id: string): 'enabled' | 'disabled' | 'missing';
  enablePlugin(id: string): Promise<void>;
  openPluginInstall(id: string): void;
  dailyTemplatePath(): string | undefined;
  dailyTemplateTarget(): string;
  fileExists(path: string): Promise<boolean>;
  ensureFolder(path: string): Promise<boolean>;
  ensureInboxNote(): Promise<boolean>;
  writeDailyTemplate(replace: boolean): Promise<'created' | 'replaced' | 'skipped'>;
}

type ChipTone = 'ok' | 'warn' | 'pending';
interface GroupHandle { content: HTMLElement; setChip(text: string, tone: ChipTone): void }
type StrKey = { [K in keyof HelmSettings]: HelmSettings[K] extends string ? K : never }[keyof HelmSettings];
type BoolKey = { [K in keyof HelmSettings]: HelmSettings[K] extends boolean ? K : never }[keyof HelmSettings];
type NumKey = 'dailyCapacityMinutes' | 'defaultEffortMinutes' | 'staleProjectDays' | 'focusMaxMinutes' | 'breakMinutes' | 'longBreakMinutes' | 'blocksBeforeLongBreak';

export const NAV_SECTIONS: { id: string; label: string; icon: string }[] = [
  { id: 'setup', label: 'Setup', icon: 'wrench' },
  { id: 'folders', label: 'Folders', icon: 'folder' },
  { id: 'daily', label: 'Daily notes', icon: 'calendar-days' },
  { id: 'horizons', label: 'Horizons', icon: 'mountain' },
  { id: 'planning', label: 'Planning', icon: 'sliders-horizontal' },
  { id: 'drawings', label: 'Notes & drawings', icon: 'pen-tool' },
  { id: 'view', label: 'View', icon: 'layout-dashboard' },
  { id: 'api', label: 'Local API', icon: 'plug' },
  { id: 'about', label: 'About', icon: 'info' },
];

export class HelmSettingTab extends PluginSettingTab {
  private active = 'setup';
  /** Bumped per render so an async Setup render that finished late is discarded instead of appended twice. */
  private renderSeq = 0;
  private sectionNavEl!: HTMLElement;
  private bodyEl!: HTMLElement;

  constructor(app: App, private host: SettingsHost) { super(app, host); }

  /** Save, and if the write fails say so and fall back to what the disk holds. */
  private async save(): Promise<void> {
    try { await this.host.saveSettings(); this.host.onSettingsChanged(); }
    catch (err) {
      console.error('[helm] could not save settings', err);
      try { await this.host.loadSettings(); } catch { /* disk unreadable; the live object is the best truth */ }
      this.renderBody();
      throw new Error('Helm: could not save that setting — reverted.');
    }
  }

  private exists(path: string): boolean {
    if (path.trim() === '') return false;
    const p = path.replace(/\/+$/, '');
    if (this.app.vault.getAbstractFileByPath(p)) return true;
    return this.app.vault.getMarkdownFiles().some((f) => f.path.startsWith(p + '/'));
  }
  private pathChip(path: string, what = 'folder'): { text: string; tone: ChipTone } {
    return path.trim() === '' ? { text: `no ${what}`, tone: 'warn' } : this.exists(path) ? { text: 'found', tone: 'ok' } : { text: 'not found', tone: 'warn' };
  }

  private group(parent: HTMLElement, o: { icon: string; title: string; subtitle: string; chip?: { text: string; tone: ChipTone } }): GroupHandle {
    const box = parent.createDiv({ cls: 'helm-sgroup' });
    const head = box.createDiv({ cls: 'helm-sgroup-head' });
    setIcon(head.createDiv({ cls: 'helm-sgroup-icon' }), o.icon);
    const titles = head.createDiv({ cls: 'helm-sgroup-titles' });
    titles.createDiv({ cls: 'helm-sgroup-title', text: o.title });
    titles.createDiv({ cls: 'helm-sgroup-sub', text: o.subtitle });
    const chip = head.createSpan({ cls: 'helm-schip' });
    setShown(chip, false);
    const setChip = (text: string, tone: ChipTone): void => {
      setShown(chip, true);
      chip.setText(text);
      chip.removeClass('helm-schip-ok', 'helm-schip-warn', 'helm-schip-pending');
      chip.addClass(`helm-schip-${tone}`);
    };
    if (o.chip) setChip(o.chip.text, o.chip.tone);
    return { content: box.createDiv({ cls: 'helm-sgroup-body' }), setChip };
  }

  /** A `?` on a row that reveals the long explanation only when asked. */
  private help(setting: Setting, text: string): void {
    let helpEl: HTMLElement | null = null;
    setting.addExtraButton((b) => b.setIcon('help-circle').setTooltip('What does this do?').onClick(() => {
      if (helpEl) { helpEl.remove(); helpEl = null; return; }
      helpEl = createDiv({ cls: 'helm-setting-help', text });
      setting.settingEl.insertAdjacentElement('afterend', helpEl);
    }));
  }
  private note(parent: HTMLElement, text: string): void { parent.createDiv({ cls: 'helm-setting-note', text }); }

  /** Text row bound to a string setting; `pick` turns it into a folder / note picker. */
  private text(parent: HTMLElement, key: StrKey, o: { name: string; desc?: string; placeholder?: string; pick?: 'folder' | 'note'; fallback?: string; after?: (v: string) => void; help?: string; type?: string }): Setting {
    const s = this.host.settings;
    const commit = async (v: string): Promise<void> => { (s as Record<StrKey, string>)[key] = v.trim() || (o.fallback ?? ''); await this.save(); o.after?.(s[key]); };
    const st = new Setting(parent).setName(o.name);
    if (o.desc) st.setDesc(o.desc);
    st.addText((t: TextComponent) => {
      t.setPlaceholder(o.placeholder ?? '').setValue(s[key]).onChange((v) => void commit(v));
      if (o.type) t.inputEl.type = o.type;
      if (o.pick) { t.inputEl.addClass('helm-path-input'); new PathSuggest(this.app, t.inputEl, o.pick, (v) => void commit(v)); }
    });
    if (o.help) this.help(st, o.help);
    return st;
  }
  private toggle(parent: HTMLElement, key: BoolKey, name: string, desc: string, help?: string): Setting {
    const s = this.host.settings;
    const st = new Setting(parent).setName(name).setDesc(desc).addToggle((t) => t.setValue(s[key]).onChange((v) => { s[key] = v; void this.save(); }));
    if (help) this.help(st, help);
    return st;
  }
  private slider(parent: HTMLElement, key: NumKey, name: string, desc: string, min: number, max: number, step: number, unit: string): void {
    const s = this.host.settings;
    const st = new Setting(parent).setName(name).setDesc(desc);
    const wrap = st.controlEl.createDiv({ cls: 'helm-slider-wrap' });
    st.addSlider((sl) => { sl.setLimits(min, max, step).setValue(s[key]).setDynamicTooltip().onChange((v) => { (s as Record<NumKey, number>)[key] = v; void this.save(); }); wrap.appendChild(sl.sliderEl); });
    void unit;
  }
  private dropdown<K extends StrKey | 'weekStartsOn'>(parent: HTMLElement, key: K, name: string, desc: string, options: Record<string, string>, after?: () => void): void {
    const s = this.host.settings as unknown as Record<string, unknown>;
    new Setting(parent).setName(name).setDesc(desc).addDropdown((d) => d.addOptions(options).setValue(String(s[key])).onChange((v) => { s[key as string] = key === 'weekStartsOn' ? Number(v) : v; void this.save().then(after); }));
  }

  /** A list of paths as removable chips plus a picker to add one. */
  private pathList(parent: HTMLElement, key: 'excludePaths' | 'extraFolders', o: { name: string; desc: string; placeholder: string; onChange?: () => void }): void {
    const s = this.host.settings;
    const st = new Setting(parent).setName(o.name).setDesc(o.desc);
    st.settingEl.addClass('helm-setting-list');
    const list = st.controlEl.createDiv({ cls: 'helm-slist' });
    const commit = async (): Promise<void> => { await this.save(); draw(); o.onChange?.(); };
    const draw = (): void => {
      list.empty();
      if (s[key].length === 0) list.createSpan({ cls: 'helm-slist-empty', text: 'none' });
      for (const p of s[key]) {
        const chip = list.createSpan({ cls: 'helm-slist-item' });
        chip.createSpan({ text: p, cls: 'helm-slist-text' });
        if (!this.exists(p)) chip.createSpan({ cls: 'helm-slist-missing', text: '· not found' });
        const x = chip.createEl('button', { cls: 'helm-slist-remove', attr: { 'aria-label': `Remove ${p}` } });
        setIcon(x, 'x');
        x.onclick = () => { s[key] = s[key].filter((q) => q !== p); void commit(); };
      }
    };
    draw();
    const row = st.controlEl.createDiv({ cls: 'helm-slist-add' });
    const input = row.createEl('input', { type: 'text', placeholder: o.placeholder, cls: 'helm-path-input' });
    const add = (v: string): void => { const p = v.trim().replace(/\/+$/, ''); if (p === '' || s[key].includes(p)) return; s[key] = [...s[key], p]; input.value = ''; void commit(); };
    new PathSuggest(this.app, input, 'folder', add);
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); add(input.value); } });
    const btn = row.createEl('button', { text: 'Add' });
    btn.onclick = () => add(input.value);
  }

  // ── shell ─────────────────────────────────────────────────────────────

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('helm-settings');
    this.sectionNavEl = containerEl.createDiv({ cls: 'helm-settings-nav' });
    this.sectionNavEl.createDiv({ cls: 'helm-settings-version', text: `Helm v${this.host.manifest.version}` });
    this.bodyEl = containerEl.createDiv({ cls: 'helm-settings-body' });
    for (const section of NAV_SECTIONS) {
      const btn = this.sectionNavEl.createEl('button', { cls: 'helm-settings-nav-item' });
      setIcon(btn.createSpan({ cls: 'helm-settings-nav-icon' }), section.icon);
      btn.createSpan({ text: section.label });
      btn.toggleClass('is-active', section.id === this.active);
      btn.onclick = () => {
        this.active = section.id;
        for (const el of Array.from(this.sectionNavEl.querySelectorAll('.helm-settings-nav-item'))) el.removeClass('is-active');
        btn.addClass('is-active');
        this.renderBody();
      };
    }
    this.renderBody();
  }

  override hide(): void { this.containerEl.removeClass('helm-settings'); super.hide(); }

  private renderBody(): void {
    const body = this.bodyEl;
    body.empty();
    // Any render supersedes a Setup render still in flight (it is async and must not land on another section).
    this.renderSeq++;
    switch (this.active) {
      case 'setup': { const seq = this.renderSeq; body.createDiv({ cls: 'helm-hint helm-setup-checking', text: 'Checking…' }); void this.gatherSetup().then((data) => { if (seq !== this.renderSeq) return; body.empty(); this.renderSetup(body, data); }); break; }
      case 'daily': this.renderDaily(body); break;
      case 'horizons': this.renderHorizons(body); break;
      case 'planning': this.renderPlanning(body); break;
      case 'drawings': this.renderDrawings(body); break;
      case 'view': this.renderView(body); break;
      case 'api': this.renderApi(body); break;
      case 'about': this.renderAbout(body); break;
      default: this.renderFolders(body);
    }
  }

  // ── setup: a checklist that repairs itself ────────────────────────────

  private goTo(section: string): void {
    this.active = section;
    for (const el of Array.from(this.sectionNavEl.querySelectorAll('.helm-settings-nav-item'))) el.toggleClass('is-active', el.textContent === NAV_SECTIONS.find((n) => n.id === section)?.label);
    this.renderBody();
  }

  private async gatherSetup(): Promise<SetupData> {
    const s = this.host.settings;
    const dc = this.host.dailyConfig();
    const plugins = [
      { id: 'core:daily-notes', name: 'Daily Notes (core)', why: 'Where today lives. Helm reads its folder, format and template.', needed: true },
      { id: 'obsidian-tasks-plugin', name: 'Tasks', why: 'The task format Helm writes (🆔 📅 ⏳ ✅ 🔁). Optional, but you get its queries and recurrence for free.', needed: false },
      { id: 'periodic-notes', name: 'Periodic Notes', why: 'Weekly / monthly / quarterly / yearly notes and their templates, which Horizons uses.', needed: false },
      { id: 'templater-obsidian', name: 'Templater', why: 'Renders the templates when Helm creates a note. Without it Helm fills in the common tags itself.', needed: false },
      { id: 'obsidian-excalidraw-plugin', name: 'Excalidraw', why: 'Drawings attached to tasks, days, periods and projects.', needed: false },
    ].map((w) => ({ ...w, status: this.host.pluginStatus(w.id) }));
    const placeSpecs: { name: string; path: string; section: string; kind: 'folder' | 'note' }[] = [
      { name: 'Projects folder', path: s.projectsFolder, section: 'folders', kind: 'folder' },
      { name: 'Habits folder', path: s.habitsFolder, section: 'folders', kind: 'folder' },
      { name: 'Inbox note', path: s.inboxNote, section: 'folders', kind: 'note' },
      { name: 'Daily notes folder', path: s.dailyNoteFolder.trim() || dc.folder, section: 'daily', kind: 'folder' },
      ...(['year', 'quarter', 'month', 'week'] as const).map((k) => ({ name: `${PERIOD_LABELS[k]} notes folder`, path: (s[({ year: 'yearlyFolder', quarter: 'quarterlyFolder', month: 'monthlyFolder', week: 'weeklyFolder' } as const)[k]] || this.host.periodicConfigFor(k).folder), section: 'horizons', kind: 'folder' as const })),
      { name: 'Drawings folder', path: s.drawingsFolder.trim() || this.host.excalidrawFolderPath() || 'Excalidraw', section: 'drawings', kind: 'folder' },
      { name: 'Notes folder', path: s.notesFolder.trim() || 'Notes', section: 'drawings', kind: 'folder' },
    ];
    const places = await Promise.all(placeSpecs.map(async (f) => ({ ...f, exists: f.path.trim() !== '' && (await this.host.fileExists(f.path)) })));
    const dailyPath = this.host.dailyTemplatePath();
    const templates: SetupData['templates'] = [{ kind: 'day', name: 'Daily note template', path: dailyPath, target: this.host.dailyTemplateTarget(), exists: dailyPath ? await this.host.fileExists(dailyPath) : false, source: dailyPath ? 'configured' : 'none', section: 'daily' }];
    for (const k of ['year', 'quarter', 'month', 'week'] as const) {
      const info = await this.host.templateInfo(k);
      templates.push({ kind: k, name: `${PERIOD_LABELS[k]} note template`, path: info.path, target: this.host.templateTargetPath(k), exists: info.exists, source: info.source, section: 'horizons' });
    }
    return { plugins, places, templates };
  }

  /** Synchronous: everything was gathered first, so the page appears in one piece. */
  private renderSetup(body: HTMLElement, data: SetupData): void {
    let issues = 0;
    const fixers: (() => Promise<void>)[] = [];
    const summary = this.group(body, { icon: 'wrench', title: 'Setup', subtitle: 'Everything Helm needs, checked. Fix a line with its button, or all of them at once.' });
    const fixAllRow = new Setting(summary.content).setName('Fix everything').setDesc('Creates every missing folder, note and template below and enables installed plugins. Missing plugins open their install page.');
    fixAllRow.settingEl.addClass('helm-setup-row');
    const rowChip = (setting: Setting, ok: boolean, okText: string, badText: string): void => {
      const c = setting.nameEl.createSpan({ cls: ['helm-schip', ok ? 'helm-schip-ok' : 'helm-schip-warn'].join(' ') });
      c.setText(ok ? okText : badText);
      if (!ok) issues++;
    };
    const refresh = (): void => this.renderBody();

    const plugins = this.group(body, { icon: 'blocks', title: 'Companion plugins', subtitle: 'Helm works without them, but this is the intended setup.' });
    for (const w of data.plugins) {
      const row = new Setting(plugins.content).setName(w.name).setDesc(w.why);
      row.settingEl.addClass('helm-setup-row');
      rowChip(row, w.status === 'enabled', 'enabled', w.status === 'disabled' ? 'installed, disabled' : w.needed ? 'not installed' : 'not installed (optional)');
      if (w.status === 'disabled') { const fix = () => this.host.enablePlugin(w.id); row.addButton((b) => b.setButtonText('Enable').setCta().onClick(async () => { await fix(); refresh(); })); fixers.push(fix); }
      if (w.status === 'missing') row.addButton((b) => b.setButtonText(w.id.startsWith('core:') ? 'Open core plugins' : 'Install…').onClick(() => this.host.openPluginInstall(w.id)));
    }

    const places = this.group(body, { icon: 'folder-tree', title: 'Folders and notes', subtitle: 'Created empty when missing; change a location in the section it belongs to.' });
    for (const f of data.places) {
      const row = new Setting(places.content).setName(f.name).setDesc(f.path || '— not set —');
      row.settingEl.addClass('helm-setup-row', 'helm-setup-path');
      rowChip(row, f.exists, 'found', f.path ? 'missing' : 'not set');
      if (!f.exists && f.path) {
        const fix = f.kind === 'note' ? () => this.host.ensureInboxNote().then(() => undefined) : () => this.host.ensureFolder(f.path).then(() => undefined);
        row.addButton((b) => b.setButtonText('Create').setCta().onClick(async () => { await fix(); refresh(); }));
        fixers.push(fix);
      }
      row.addButton((b) => b.setButtonText('Change…').onClick(() => this.goTo(f.section)));
    }

    const tpls = this.group(body, { icon: 'file-plus-2', title: 'Templates', subtitle: 'Helm ships a template for each kind; a missing one is written into your templates folder.' });
    for (const t of data.templates) {
      const row = new Setting(tpls.content).setName(t.name).setDesc(t.path ?? `none configured — would be created as ${t.target}`);
      row.settingEl.addClass('helm-setup-row', 'helm-setup-path');
      rowChip(row, t.exists, 'found', t.source === 'none' ? 'none' : t.source === 'built-in' ? 'built-in (not in vault)' : 'missing');
      if (!t.exists) {
        const fix = t.kind === 'day' ? () => this.host.writeDailyTemplate(false).then(() => undefined) : () => this.host.writeTemplate(t.kind as PeriodKind, false).then(() => undefined);
        row.addButton((b) => b.setButtonText('Create').setCta().onClick(async () => { await fix(); refresh(); }));
        fixers.push(fix);
      }
      row.addButton((b) => b.setButtonText('Change…').onClick(() => this.goTo(t.section)));
    }

    summary.setChip(issues === 0 ? 'all good' : `${issues} to fix`, issues === 0 ? 'ok' : 'warn');
    if (fixers.length === 0) fixAllRow.setDesc('Nothing to fix — Helm is ready.');
    else fixAllRow.addButton((b) => b.setButtonText(`Fix ${fixers.length} item${fixers.length === 1 ? '' : 's'}`).setCta().onClick(async () => { b.setButtonText('Working…'); for (const f of fixers) { try { await f(); } catch (e) { console.warn('[helm] setup fix failed', e); } } this.host.onSettingsChanged(); refresh(); }));
  }

  // ── folders ───────────────────────────────────────────────────────────

  private renderFolders(body: HTMLElement): void {
    const s = this.host.settings;
    const where = this.group(body, { icon: 'folder', title: 'Where things live', subtitle: 'Projects, habits and the inbox. Start typing to pick from the vault.', chip: this.pathChip(s.projectsFolder) });
    this.text(where.content, 'projectsFolder', { name: 'Projects folder', desc: 'One folder per project with a note of the same name inside.', placeholder: DEFAULT_SETTINGS.projectsFolder, pick: 'folder', fallback: DEFAULT_SETTINGS.projectsFolder, after: (v) => where.setChip(this.pathChip(v).text, this.pathChip(v).tone), help: 'Any note with “type: project” in its frontmatter is a project wherever it lives, but this is where Helm looks first and where “New project” creates folders. Only a folder note (Folder/Folder.md) can be an umbrella for sub-projects.' });
    this.text(where.content, 'habitsFolder', { name: 'Habits folder', desc: 'Notes with “type: habit”. Uploaded icons go in an “icons” subfolder.', placeholder: DEFAULT_SETTINGS.habitsFolder, pick: 'folder', fallback: DEFAULT_SETTINGS.habitsFolder });
    this.text(where.content, 'inboxNote', { name: 'Inbox note', desc: 'Where captures with no date and no project land.', placeholder: DEFAULT_SETTINGS.inboxNote, pick: 'note', fallback: DEFAULT_SETTINGS.inboxNote });
    this.text(where.content, 'daybookHeading', { name: 'Daybook heading', desc: 'The heading a day’s diary lives under in its note.', placeholder: 'Daybook', fallback: 'Daybook' });
    this.text(where.content, 'archiveFolder', { name: 'Archive folder', desc: '“Archive project” moves a project folder here.', placeholder: DEFAULT_SETTINGS.archiveFolder, pick: 'folder', help: 'Keep the archive in the excluded paths below so archived projects stay out of the index and the Inbox.' });
    const scan = this.group(body, { icon: 'scan-search', title: 'What Helm scans', subtitle: 'Keep the index lean: skip archives, pull in extra task notes.' });
    const scanChip = (): void => scan.setChip(`${s.excludePaths.length} excluded · ${s.extraFolders.length} extra`, 'pending');
    scanChip();
    this.pathList(scan.content, 'excludePaths', { name: 'Never index these paths', desc: 'Path prefixes Helm skips entirely — archives, old task boards.', placeholder: 'Pick a folder to exclude…', onChange: scanChip });
    this.pathList(scan.content, 'extraFolders', { name: 'Extra folders to scan', desc: 'Tasks in these notes show up under “Tasks in other notes” in the Inbox and can be planned onto a day.', placeholder: 'Pick a folder to scan…', onChange: scanChip });
  }

  // ── daily notes ───────────────────────────────────────────────────────

  private renderDaily(body: HTMLElement): void {
    const s = this.host.settings;
    const dc = this.host.dailyConfig();
    const custom = (): boolean => !!(s.dailyNoteFolder || s.dailyNoteFormat || s.dailyNoteTemplate);
    const loc = this.group(body, { icon: 'calendar-days', title: 'Daily note location', subtitle: 'Leave everything empty to follow the Daily Notes / Periodic Notes plugin.', chip: custom() ? { text: 'custom', tone: 'ok' } : { text: 'follows Obsidian', tone: 'pending' } });
    const chip = (): void => loc.setChip(custom() ? 'custom' : 'follows Obsidian', custom() ? 'ok' : 'pending');
    this.note(loc.content, `Obsidian currently says: folder “${dc.folder || 'not configured'}”, format “${dc.format || 'YYYY-MM-DD'}”, template “${dc.template || 'none'}”.`);
    this.text(loc.content, 'dailyNoteFolder', { name: 'Folder', desc: 'Override only if Helm should look somewhere else.', placeholder: dc.folder || 'follows Obsidian', pick: 'folder', after: chip });
    this.text(loc.content, 'dailyNoteFormat', { name: 'Date format', desc: 'Moment format of the note path inside the folder; slashes make subfolders.', placeholder: dc.format || 'YYYY-MM-DD', after: chip, help: 'Example: YYYY/MM - MMMM/WW/DD, dddd, MMM, YYYY. Helm reads this to find the note for any date and to create missing ones.' });
    this.text(loc.content, 'dailyNoteTemplate', { name: 'Template', desc: 'Used when Helm has to create a daily note.', placeholder: dc.template || 'follows Obsidian', pick: 'note', after: chip, help: 'Templater is asked to render the note when it is installed; otherwise {{date:FORMAT}}, {{title}} and the common Templater date tags are filled in by Helm.' });

    const layout = this.group(body, { icon: 'list-tree', title: 'Plan layout', subtitle: 'Which sections of a daily note Helm writes into.', chip: { text: s.planHeading, tone: 'pending' } });
    this.text(layout.content, 'planHeading', { name: 'Plan heading', desc: 'Used only when a note has no Morning / Afternoon / Evening sections of its own.', placeholder: '## Plan', fallback: '## Plan', after: (v) => layout.setChip(v, 'pending'), help: 'Helm adopts the sections your template already has (Habits, Morning, Afternoon, Evening, Anytime — with or without an “A.” prefix, under any parent heading). Only when none exist does it create this heading with sub-sections under it. Nothing outside those sections is touched.' });
    this.dropdown(layout.content, 'regionPlacement', 'Where a new plan heading goes', 'Only matters for a note that has none of the sections yet.', { 'before-first-heading': 'Before the first heading', 'after-anchor': 'After a heading of my choosing', end: 'At the end of the note' }, () => this.renderBody());
    if (s.regionPlacement === 'after-anchor') this.text(layout.content, 'regionAnchor', { name: 'Anchor heading', desc: 'Exact heading text, e.g. “## Tasks”. Falls back to “before the first heading” when missing.', placeholder: '## Tasks' });
    this.toggle(layout.content, 'showTimeBlocks', 'Show day-planner time blocks', 'Lines like “- [ ] 08:00 - 09:00: …” outside Helm’s sections appear on Today as time blocks.');

    const parts = this.group(body, { icon: 'sun', title: 'Parts of the day', subtitle: 'Timed lines fall into Morning, Afternoon or Evening by their start time.', chip: { text: `${s.morningEnds} · ${s.afternoonEnds}`, tone: 'pending' } });
    const partsChip = (): void => parts.setChip(`${s.morningEnds} · ${s.afternoonEnds}`, 'pending');
    this.text(parts.content, 'dayStarts', { name: 'Day starts at', desc: 'When the morning begins — the first time Helm suggests.', placeholder: '08:00', fallback: '08:00', type: 'time' });
    this.text(parts.content, 'morningEnds', { name: 'Morning ends at', placeholder: '12:00', fallback: '12:00', type: 'time', after: partsChip });
    this.text(parts.content, 'afternoonEnds', { name: 'Afternoon ends at', placeholder: '18:00', fallback: '18:00', type: 'time', after: partsChip });
    this.text(parts.content, 'dayEnds', { name: 'Day ends at', desc: 'The last time Helm will suggest for a slot.', placeholder: '22:00', fallback: '22:00', type: 'time' });

    const beh = this.group(body, { icon: 'wand-sparkles', title: 'Behaviour', subtitle: 'What Helm does on its own while you work.' });
    this.toggle(beh.content, 'autoMoveRecurring', 'Move spawned recurrences to their date', 'When a recurring task is ticked, the next occurrence lands in the same note dated later. Helm moves it into the right day’s note.', 'Only occurrences dated today or later move automatically; older ones are left for the “Move recurring tasks to their next date” command, which moves everything.');
    this.toggle(beh.content, 'defaultCaptureTime', 'Capture starts at the current hour', 'A task captured for today gets the current hour as start time (14:37 → 14:00); the end follows the effort.');
    this.toggle(beh.content, 'writeCreatedDate', 'Stamp ➕ created date on new tasks', 'Off keeps daily notes clean; on gives every captured task an Obsidian Tasks created date.');
    this.toggle(beh.content, 'foldStepsByDefault', 'Start with steps folded', 'A task with steps shows only itself and its count until you open it. Tasks you have folded or unfolded by hand keep what you chose — this is only for the ones you have never touched.', 'Press the twisty beside a task to fold or open it; alt-click folds the whole list at once. Your choices are remembered between sessions.');
  }

  // ── horizons ──────────────────────────────────────────────────────────

  private renderHorizons(body: HTMLElement): void {
    const s = this.host.settings;
    const goals = this.group(body, { icon: 'target', title: 'Goals', subtitle: 'Goals are checkbox lines in your yearly, quarterly, monthly and weekly notes.', chip: { text: s.goalsHeading, tone: 'pending' } });
    this.text(goals.content, 'goalsHeading', { name: 'Goals heading', desc: 'The heading under which goals live in a periodic note.', placeholder: '## Goals', fallback: '## Goals', after: (v) => goals.setChip(v, 'pending'), help: 'A project bound to a goal (“Serves goal” in the project form) rolls its progress up into that goal on the Horizons tab.' });

    const kinds = [['year', 'Yearly notes', 'yearlyFolder', 'yearlyFormat', 'YYYY'], ['quarter', 'Quarterly notes', 'quarterlyFolder', 'quarterlyFormat', 'YYYY-[Q]Q'], ['month', 'Monthly notes', 'monthlyFolder', 'monthlyFormat', 'YYYY-MM'], ['week', 'Weekly notes', 'weeklyFolder', 'weeklyFormat', 'gggg-[W]ww']] as const;
    const custom = (): boolean => kinds.some(([, , fk, fmk]) => s[fk] !== '' || s[fmk] !== '');
    const per = this.group(body, { icon: 'calendar-range', title: 'Periodic notes', subtitle: 'Leave empty to follow the Periodic Notes plugin.', chip: custom() ? { text: 'custom', tone: 'ok' } : { text: 'follows Periodic Notes', tone: 'pending' } });
    const chip = (): void => per.setChip(custom() ? 'custom' : 'follows Periodic Notes', custom() ? 'ok' : 'pending');
    const tplKeys: Record<PeriodKind, 'yearlyTemplate' | 'quarterlyTemplate' | 'monthlyTemplate' | 'weeklyTemplate'> = { year: 'yearlyTemplate', quarter: 'quarterlyTemplate', month: 'monthlyTemplate', week: 'weeklyTemplate' };
    for (const [kind, label, fk, fmk, fallbackFmt] of kinds) {
      const pc = this.host.periodicConfigFor(kind);
      per.content.createDiv({ cls: 'helm-sgroup-label', text: label });
      this.note(per.content, `Periodic Notes says: ${pc.folder ? `“${pc.folder}”` : 'no folder'} · ${pc.format || fallbackFmt}${pc.template ? ` · template “${pc.template}”` : ''}.`);
      this.text(per.content, fk, { name: 'Folder', placeholder: pc.folder || 'follows Periodic Notes', pick: 'folder', after: chip });
      this.text(per.content, fmk, { name: 'Date format', placeholder: pc.format || fallbackFmt, after: chip });
      const tplRow = this.text(per.content, tplKeys[kind], { name: 'Template', placeholder: pc.template || 'Helm’s built-in template', pick: 'note', after: () => { chip(); void describe(); } });
      const describe = async (): Promise<void> => { const i = await this.host.templateInfo(kind); tplRow.setDesc(i.source === 'built-in' ? 'Using Helm’s built-in template.' : `${i.source === 'custom' ? 'Your template' : 'Periodic Notes’ template'}${i.exists ? '' : ' — note not found, Helm’s built-in one is used until it exists'}.`); };
      void describe();
    }

    const tpl = this.group(body, { icon: 'file-plus-2', title: 'Template notes', subtitle: 'Helm ships a template for each kind: navigation links, a Goals section, focus and review. Write them into your vault to edit them.' });
    for (const [kind, label] of kinds) {
      const target = this.host.templateTargetPath(kind);
      const row = new Setting(tpl.content).setName(`${label.replace(' notes', '')} template`).setDesc(target);
      row.settingEl.addClass('helm-setting-template');
      void this.host.templateInfo(kind).then((i) => {
        const exists = i.exists && i.path === target;
        row.addButton((b) => b.setButtonText(exists ? 'Replace…' : 'Create').setCta().onClick(async () => {
          if (exists && !(await confirmModal({ app: this.app }, { title: 'Replace template', body: `Replace “${target}” with Helm’s built-in ${label.toLowerCase().replace(' notes', '')} template? The current note is overwritten.`, cta: 'Replace', warning: true }))) return;
          const r = await this.host.writeTemplate(kind, exists);
          row.setDesc(`${target} — ${r}`);
          this.renderBody();
        }));
      });
    }

    const auto = this.group(body, { icon: 'wand-sparkles', title: 'Automation', subtitle: 'Periodic notes that create themselves.', chip: s.autoCreatePeriodicNotes ? { text: 'on', tone: 'ok' } : { text: 'off', tone: 'pending' } });
    this.toggle(auto.content, 'autoCreatePeriodicNotes', 'Create this period’s notes on startup', 'When Helm loads it makes sure this week’s, month’s, quarter’s and year’s notes exist, from the templates above.');
    new Setting(auto.content).setName('Create them now').setDesc('This week, this month, this quarter and this year — only the ones missing.').addButton((b) => b.setButtonText('Create now').onClick(async () => { const c = await this.host.createCurrentPeriodicNotes(); b.setButtonText(c.length === 0 ? 'All present' : `Created ${c.length}`); }));
  }

  // ── planning ──────────────────────────────────────────────────────────

  private renderPlanning(body: HTMLElement): void {
    const s = this.host.settings;
    const cap = this.group(body, { icon: 'gauge', title: 'Capacity', subtitle: 'What a day holds and what an unestimated task costs.', chip: { text: `${Math.round(s.dailyCapacityMinutes / 60 * 10) / 10}h a day`, tone: 'pending' } });
    this.slider(cap.content, 'dailyCapacityMinutes', 'Daily capacity', 'Minutes of focused work a day holds. Drives the capacity bar on Today.', 60, 720, 30, 'min');
    this.slider(cap.content, 'defaultEffortMinutes', 'Default effort', 'Minutes assumed for a task without a ⏱️ estimate.', 5, 120, 5, 'min');

    const focus = this.group(body, { icon: 'timer', title: 'Focus and breaks', subtitle: 'How long a stretch of work is, and the rests around it. “Fit the day” and “Fit the week” use these.' });
    this.slider(focus.content, 'focusMaxMinutes', 'Longest stretch', 'A task longer than this is split into equal stretches.', 15, 120, 5, 'min');
    this.slider(focus.content, 'breakMinutes', 'Break', 'After each stretch.', 0, 30, 1, 'min');
    this.slider(focus.content, 'longBreakMinutes', 'Long break', 'After a few stretches in a row.', 0, 60, 5, 'min');
    this.slider(focus.content, 'blocksBeforeLongBreak', 'Stretches before a long break', '', 2, 8, 1, '');
    this.text(focus.content, 'claudeCommand', { name: 'Claude command', desc: 'The CLI “Fit the day” and “Fit the week” ask for estimates. Leave empty to use Helm’s own sizing only.', placeholder: 'claude', fallback: 'claude' });

    const rhythm = this.group(body, { icon: 'repeat', title: 'Rhythm', subtitle: 'Wrap-up, review and the shape of the week.' });
    this.dropdown(rhythm.content, 'rolloverTarget', 'Wrap-up default for unfinished tasks', 'What Wrap up proposes for tasks that did not get done.', { tomorrow: 'Move to tomorrow', unschedule: 'Take off the calendar' });
    this.slider(rhythm.content, 'staleProjectDays', 'Stale project after', 'Days without activity before an active project is flagged in Review.', 3, 60, 1, 'days');
    this.dropdown(rhythm.content, 'weekStartsOn', 'Week starts on', 'Affects week numbers, the Calendar and “next week” in capture.', { '1': 'Monday', '7': 'Sunday' });

    const writing = this.group(body, { icon: 'pencil', title: 'Writing', subtitle: 'How Helm writes into your notes.' });
    this.dropdown(writing.content, 'indentUnit', 'Indent for new subtasks', 'Match what your editor uses.', { '\t': 'Tab', '  ': 'Two spaces', '    ': 'Four spaces' });
    this.text(writing.content, 'followupTag', { name: 'Follow-up tag', desc: 'Offered as a toggle in “Follow up…” (never added on its own), without the #.', placeholder: 'followup', fallback: 'followup' });
    this.text(writing.content, 'captureTags', { name: 'Quick tags in Capture', desc: 'One-click toggles under the text, comma separated, without the #. Empty hides the row.', placeholder: 'meeting, followup, task' });
  }

  // ── drawings ──────────────────────────────────────────────────────────

  private renderDrawings(body: HTMLElement): void {
    const s = this.host.settings;
    const exFolder = this.host.excalidrawFolderPath();
    const where = this.group(body, { icon: 'pen-tool', title: 'Where drawings live', subtitle: 'Excalidraw drawings Helm creates or links for tasks, days, weeks, months, quarters, years and projects.', chip: s.drawingsFolder ? this.pathChip(s.drawingsFolder) : exFolder ? { text: 'follows Excalidraw', tone: 'pending' } : { text: 'Excalidraw not found', tone: 'warn' } });
    this.note(where.content, exFolder ? `The Excalidraw plugin keeps new drawings in “${exFolder}”; Helm follows it unless you set a folder here.` : 'The Excalidraw plugin is not installed or has no folder set; Helm uses “Excalidraw” unless you set a folder here.');
    this.text(where.content, 'drawingsFolder', { name: 'Folder', desc: 'For drawings attached to days, periods and tasks.', placeholder: exFolder ?? 'Excalidraw', pick: 'folder', after: (v) => where.setChip(v ? this.pathChip(v).text : 'follows Excalidraw', v ? this.pathChip(v).tone : 'pending') });
    this.toggle(where.content, 'projectDrawingsInProjectFolder', 'Project drawings live in the project folder', 'Next to the project note, like the drawings you already keep there.');
    this.text(where.content, 'drawingTemplate', { name: 'Drawing template', desc: 'An Excalidraw note to copy for new drawings (grid, colours, frames). Empty = blank.', placeholder: 'Excalidraw/Templates/Grid enabled.excalidraw', pick: 'note' });
    this.toggle(where.content, 'embedDrawings', 'Embed new drawings in the note', 'A `![[…excalidraw]]` line under a Diagrams heading in the daily, periodic or project note, so the drawing shows up inside the note too.');

    const notes = this.group(body, { icon: 'sticky-note', title: 'Notes', subtitle: 'Plain notes attached to tasks, days, periods and projects — created or linked the same way as drawings.', chip: this.pathChip(s.notesFolder) });
    this.text(notes.content, 'notesFolder', { name: 'Notes folder', desc: 'For new notes attached to tasks, days and periods.', placeholder: 'Notes', pick: 'folder', fallback: 'Notes', after: (v) => notes.setChip(this.pathChip(v).text, this.pathChip(v).tone) });
    this.toggle(notes.content, 'projectNotesInProjectFolder', 'Project notes live in the project folder', 'Next to the project note.');
    this.toggle(notes.content, 'linkNotes', 'List linked notes in the note', 'A `- [[Note]]` line under a Notes heading in the daily, periodic or project note.');
    this.note(notes.content, 'A note belongs to a task when it carries helm-task in its frontmatter or the task’s own text links it (“Call the plumber || [[Plumber quotes]]”). It belongs to a project, day or period when it carries the matching key or is listed under that note’s Notes heading. Any note in the vault can be linked; the key is what makes Helm find it.');

    const how = this.group(body, { icon: 'link', title: 'How drawings are found', subtitle: 'Nothing to configure — this is what Helm looks at.' });
    this.note(how.content, 'A drawing belongs to a project when it sits in the project’s folder, when the project note embeds it, or when it links the project. It belongs to a day or a period when its name starts with that note’s title (“26, Wednesday, Aug, 2026 — flow”, “2026-W35 map”), when that note embeds it, or when its text links the note. It belongs to a task when Helm made it for that task or its text mentions the task’s 🆔. Drawings Helm creates carry helm-task / helm-project / helm-date / helm-period frontmatter, which always wins.');
  }

  // ── view ──────────────────────────────────────────────────────────────

  private renderView(body: HTMLElement): void {
    const s = this.host.settings;
    const open = this.group(body, { icon: 'layout-dashboard', title: 'Opening Helm', subtitle: 'Where the view starts and whether it opens by itself.' });
    this.dropdown(open.content, 'defaultTab', 'Tab to open on', '', { today: 'Today', week: 'Calendar', projects: 'Projects', habits: 'Habits', inbox: 'Inbox', review: 'Review', goals: 'Goals', horizons: 'Horizons', dashboard: 'Dashboard' });
    this.toggle(open.content, 'openOnStartup', 'Open Helm on startup', 'Opens the Helm view when the vault loads.');

    this.renderCalendarGrid(body);
    this.renderCalendarColors(body);
    this.renderCalendarFeeds(body);

    const dev = this.group(body, { icon: 'bug', title: 'Developer', subtitle: 'Only useful when testing Helm itself.', chip: s.developerActions ? { text: 'on', tone: 'warn' } : { text: 'off', tone: 'pending' } });
    this.toggle(dev.content, 'developerActions', 'Developer actions', 'Adds the “Run self-test” command, which writes a report note into the vault.').settingEl.addClass('helm-setting-dev');
    if (s.developerActions) new Setting(dev.content).setName('Self-test').setDesc('Runs Helm’s checks against this vault and writes “Helm Self-Test Report.md”.').addButton((b) => b.setButtonText('Run self-test').onClick(() => { (this.app as unknown as { commands?: { executeCommandById?: (id: string) => void } }).commands?.executeCommandById?.('helm-planner:self-test'); }));
  }

  /** The time grid: slot length, shading, and what the status bar and reminders say. */
  private renderCalendarGrid(body: HTMLElement): void {
    const s = this.host.settings;
    const g = this.group(body, { icon: 'calendar-clock', title: 'Calendar', subtitle: 'The time grid, the status bar and reminders.' });
    const set = async (patch: Partial<HelmSettings>): Promise<void> => { Object.assign(this.host.settings, patch); await this.save(); };
    new Setting(g.content).setName('Slot length').setDesc('What a drag on the grid snaps to, and the faint lines between the hours.')
      .addDropdown((d) => d.addOptions({ '15': '15 minutes', '30': '30 minutes', '60': '1 hour' }).setValue(String(s.calendarSlotMinutes)).onChange((v) => void set({ calendarSlotMinutes: Number(v) as 15 | 30 | 60 })));
    new Setting(g.content).setName('Shade the hours outside the working day').setDesc('Before “Day starts” and after “Day ends” (Planning), a shade darker.')
      .addToggle((t) => t.setValue(s.calendarShadeOffHours).onChange((v) => void set({ calendarShadeOffHours: v })));
    new Setting(g.content).setName('What is on now, in the status bar').setDesc('“Now: Standup · 12 min left” or “Next: Lunch at 12:30”. Click it to open today on the calendar. Desktop only.')
      .addToggle((t) => t.setValue(s.statusBarNow).onChange((v) => void set({ statusBarNow: v })));
    new Setting(g.content).setName('Remind me before a timed task').setDesc('A notice in Obsidian before a task or a calendar-feed event with a time starts, while Obsidian is open.')
      .addDropdown((d) => d.addOptions({ '0': 'Off', '5': '5 minutes before', '10': '10 minutes before', '15': '15 minutes before', '30': '30 minutes before' }).setValue(String(s.reminderMinutes)).onChange((v) => void set({ reminderMinutes: Number(v) })));
  }

  /** Calendar feeds (.ics): read-only on the grid, in their own colour. */
  private renderCalendarFeeds(body: HTMLElement): void {
    const feeds = (): HelmSettings['calendarFeeds'] => this.host.settings.calendarFeeds;
    const g = this.group(body, { icon: 'calendar-range', title: 'Calendar feeds', subtitle: 'Show a Google, Outlook or iCloud calendar on the grid, read-only. Paste its secret iCal / .ics address.', chip: feeds().length ? { text: `${feeds().filter((f) => f.enabled).length} on`, tone: 'ok' } : { text: 'none', tone: 'pending' } });
    const write = async (next: HelmSettings['calendarFeeds'], refetch = false): Promise<void> => { this.host.settings.calendarFeeds = next; await this.save(); if (refetch) await this.host.refreshFeeds?.(); this.renderBody(); };
    for (const f of feeds()) {
      const st = this.host.feedStatus?.(f.id);
      const desc = !f.enabled ? 'Off' : st?.error ? `Could not read it: ${st.error}` : st?.fetchedAt ? `${st.events} events · read ${new Date(st.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'Not read yet';
      const row = new Setting(g.content).setName(f.name).setDesc(desc)
        .addColorPicker((p) => p.setValue(f.color).onChange((c) => void write(feeds().map((x) => (x.id === f.id ? { ...x, color: c } : x)))))
        .addToggle((t) => t.setValue(f.enabled).onChange((v) => void write(feeds().map((x) => (x.id === f.id ? { ...x, enabled: v } : x)), v)))
        .addExtraButton((b) => b.setIcon('trash').setTooltip('Remove this feed').onClick(() => void write(feeds().filter((x) => x.id !== f.id))));
      if (st?.error) row.descEl.addClass('mod-warning');
    }
    let name = '';
    let url = '';
    new Setting(g.content).setName('Add a feed').setDesc('Google: calendar settings → “Secret address in iCal format”. Outlook: Settings → Shared calendars → Publish → ICS. Kept in Helm’s settings on this vault.')
      .addText((t) => t.setPlaceholder('Name').onChange((v) => { name = v; }))
      .addText((t) => { t.setPlaceholder('https://… .ics').onChange((v) => { url = v; }); t.inputEl.addClass('helm-feed-url'); })
      .addButton((b) => b.setButtonText('Add').onClick(() => {
        if (!/^(https?|webcal):\/\//i.test(url.trim())) { new Notice('Helm: that is not a web address (https:// or webcal://).'); return; }
        const id = `feed-${Date.now().toString(36)}`;
        void write([...feeds(), { id, name: name.trim() || 'Calendar', url: url.trim(), color: CALENDAR_SWATCHES[(feeds().length + 5) % CALENDAR_SWATCHES.length]!, enabled: true }], true);
      }));
    if (feeds().length) new Setting(g.content).setName('Read them again now').addButton((b) => b.setButtonText('Refresh').onClick(() => void this.host.refreshFeeds?.().then(() => this.renderBody())));
  }

  /** Calendar colours: tinted or solid, a colour per #tag, a colour per project (set from a task's menu). */
  private renderCalendarColors(body: HTMLElement): void {
    const cc = (): HelmSettings['calendarColors'] => this.host.settings.calendarColors;
    const count = Object.keys(cc().tags).length + Object.keys(cc().projects).length;
    const g = this.group(body, { icon: 'palette', title: 'Calendar colours', subtitle: 'Paint blocks on the calendar by #tag or by project. A tag colour wins over a project colour; a habit keeps its own.', chip: count ? { text: `${count} set`, tone: 'ok' } : { text: 'none yet', tone: 'pending' } });
    const write = async (next: HelmSettings['calendarColors']): Promise<void> => { this.host.settings.calendarColors = next; await this.save(); this.renderBody(); };
    new Setting(g.content).setName('Style').setDesc('Tinted is a soft fill with a coloured edge. Solid fills the block, with black or white text — whichever reads better.')
      .addDropdown((d) => d.addOptions({ tinted: 'Tinted', solid: 'Solid' }).setValue(cc().style).onChange((v) => void write({ ...cc(), style: v === 'solid' ? 'solid' : 'tinted' })));
    const rule = (label: string, color: string, onColor: (c: string) => void, onRemove: () => void): void => {
      new Setting(g.content).setName(label)
        .addColorPicker((p) => p.setValue(color).onChange((c) => onColor(c)))
        .addExtraButton((b) => b.setIcon('x').setTooltip('No colour').onClick(onRemove));
    };
    for (const [tag, color] of Object.entries(cc().tags).sort()) {
      rule(`#${tag}`, color, (c) => void write({ ...cc(), tags: { ...cc().tags, [tag]: c } }), () => { const tags = { ...cc().tags }; delete tags[tag]; void write({ ...cc(), tags }); });
    }
    for (const [id, color] of Object.entries(cc().projects)) {
      rule(`Project: ${this.host.projectTitle?.(id) ?? id}`, color, (c) => void write({ ...cc(), projects: { ...cc().projects, [id]: c } }), () => { const projects = { ...cc().projects }; delete projects[id]; void write({ ...cc(), projects }); });
    }
    let tagIn = '';
    let colorIn = CALENDAR_SWATCHES[Object.keys(cc().tags).length % CALENDAR_SWATCHES.length]!;
    new Setting(g.content).setName('Add a tag colour').setDesc('A project gets its colour from a task’s menu: right-click → Colour on the calendar.')
      .addText((t) => t.setPlaceholder('#meeting').onChange((v) => { tagIn = v; }))
      .addColorPicker((p) => p.setValue(colorIn).onChange((c) => { colorIn = c; }))
      .addButton((b) => b.setButtonText('Add').onClick(() => { const tag = normaliseTag(tagIn); if (tag) void write({ ...cc(), tags: { ...cc().tags, [tag]: colorIn } }); }));
  }

  // ── about ─────────────────────────────────────────────────────────────

  // ── local API ─────────────────────────────────────────────────────────

  private renderApi(body: HTMLElement): void {
    const s = this.host.settings;
    const state = this.host.apiStatus();
    const bind = s.apiBind ?? 'loopback';
    const urls = state.running ? state.urls : this.host.apiUrlsFor(bind, s.apiPort);
    const where = state.host === '0.0.0.0' ? 'every interface' : state.host ?? (bind === 'loopback' ? '127.0.0.1' : bind);
    const g = this.group(body, {
      icon: 'plug', title: 'Local API', subtitle: 'Let other tools — scripts, an AI agent, the Helm iPhone app — read and change your tasks through Helm.',
      chip: state.mobile ? { text: s.apiEnabled ? 'not available on mobile' : 'off', tone: 'pending' as const } : state.error ? { text: state.error, tone: 'warn' as const } : state.running ? { text: `on · ${where}:${state.port ?? s.apiPort}`, tone: state.host === '0.0.0.0' ? 'warn' as const : 'ok' as const } : { text: 'off', tone: 'pending' as const },
    });
    if (state.mobile) g.content.createEl('p', { cls: 'helm-hint', text: 'The API runs in the desktop app only — it needs a network server the mobile app does not have. These settings sync to your desktop and apply there; nothing listens on this device.' });
    g.content.createEl('p', { cls: 'helm-hint', text: 'Helm serves JSON on this machine only unless you choose otherwise below, and every request must carry the token. Calls go through the same code the buttons use, so ids, daily-note mirrors and subtasks stay consistent.' });
    new Setting(g.content).setName('Serve the API').setDesc('Starts when you switch it on, and whenever Obsidian starts.')
      .addToggle((t) => t.setValue(s.apiEnabled).onChange((v) => void (async () => {
        if (v && s.apiToken === '') s.apiToken = this.host.newApiToken();
        s.apiEnabled = v;
        await this.host.saveSettings();
        await this.host.restartApi();
        this.renderBody();
      })()));
    new Setting(g.content).setName('Port').setDesc('Change it if something else already uses this one.')
      .addText((t) => t.setPlaceholder('27125').setValue(String(s.apiPort)).onChange((v) => void (async () => {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1024 || n > 65535) return;
        s.apiPort = n;
        await this.host.saveSettings();
        await this.host.restartApi();
        this.renderBody();
      })()));
    new Setting(g.content).setName('Reachable from')
      .setDesc('This Mac only is the safe default. Tailscale: reachable from your other Tailscale devices, e.g. the Helm iPhone app. Traffic is encrypted by WireGuard; the token is still required. All interfaces: every network this machine is on — only behind a firewall you trust.')
      .addDropdown((d) => d.addOptions({ loopback: 'This machine only (127.0.0.1)', tailscale: 'Tailscale (your tailnet)', all: 'All interfaces (0.0.0.0)' }).setValue(bind).onChange((v) => void (async () => {
        // Every interface sends the token in clear text over plain HTTP: ask, and put the menu back on a no.
        if (v === 'all' && !(await confirmModal({ app: this.app }, {
          title: 'Listen on every interface?',
          body: 'The API speaks plain HTTP, so the token travels in clear text. Anyone on the same Wi-Fi, Ethernet or hotspot who sees one request can reuse it to read, change and delete your vault.\n\nHelm only answers private addresses (this machine, your LAN, Tailscale, link-local); a public address is refused. Tailscale is the safer way to reach Helm from another device.',
          cta: 'Listen on every interface',
          warning: true,
        }))) { d.setValue(bind); return; }
        s.apiBind = v as HelmSettings['apiBind'];
        await this.host.saveSettings();
        await this.host.restartApi();
        this.renderBody();
      })()));
    new Setting(g.content).setName('Token').setDesc('Send it as “Authorization: Bearer <token>”. Treat it like a password.')
      .addText((t) => { t.setValue(s.apiToken).setDisabled(true); t.inputEl.addClass('helm-api-token'); })
      .addButton((b) => b.setButtonText('Copy').onClick(() => { void navigator.clipboard.writeText(s.apiToken); new Notice('Token copied.'); }))
      .addButton((b) => b.setButtonText('New token').setWarning().onClick(() => void (async () => {
        s.apiToken = this.host.newApiToken();
        await this.host.saveSettings();
        await this.host.restartApi();
        this.renderBody();
        new Notice('New token — anything using the old one has to be updated.');
      })()));
    const base = urls[0] ?? `http://127.0.0.1:${state.port ?? s.apiPort}${API_BASE}`;
    const token = s.apiToken || '<token>';
    const urlSetting = new Setting(g.content).setName(state.running ? 'Base URL' : 'Base URL (when on)').setDesc(bind === 'loopback' ? 'What a script on this Mac uses.' : 'What the phone (or another device) uses; the Tailscale address is listed first.');
    // Addresses are long and the settings pane is not: the list goes under the words, full width,
    // rather than into the control slot beside them where it overflows across the description.
    urlSetting.settingEl.addClass('helm-api-baseurl');
    const list = urlSetting.controlEl.createEl('div', { cls: 'helm-api-urls' });
    for (const u of urls) {
      const row = list.createEl('div', { cls: 'helm-api-url' });
      row.createEl('code', { text: u });
      const copy = row.createEl('button', { text: 'Copy' });
      copy.addEventListener('click', () => { void navigator.clipboard.writeText(u); new Notice('URL copied.'); });
    }
    if (bind === 'tailscale' && !urls.some((u) => /\/\/100\./.test(u))) list.createEl('div', { cls: 'helm-hint', text: 'No Tailscale address found on this machine — is Tailscale running? Until it is, Helm listens on 127.0.0.1.' });
    // Nobody reads a curl command — they copy it. One command per row with a label and a Copy button;
    // the token stays out of the visible text (one export line carries it), so nothing wraps into soup
    // and a screenshot of this page does not hand the token to whoever sees it.
    g.content.createEl('p', { cls: 'helm-hint', text: 'Try it from a terminal — copy the token line once, then any command:' });
    const shortTok = token.length > 12 ? `${token.slice(0, 4)}…${token.slice(-4)}` : token;
    const examples: { label: string; shown: string; copy: string }[] = [
      { label: 'Once per shell', shown: `export HELM_TOKEN=${shortTok}`, copy: `export HELM_TOKEN=${token}` },
      { label: 'Is it alive?', shown: `curl -s ${base}/health -H "Authorization: Bearer $HELM_TOKEN"`, copy: `curl -s ${base}/health -H "Authorization: Bearer $HELM_TOKEN"` },
      { label: 'Five open tasks', shown: `curl -s "${base}/tasks?status=open&limit=5" -H "Authorization: Bearer $HELM_TOKEN"`, copy: `curl -s "${base}/tasks?status=open&limit=5" -H "Authorization: Bearer $HELM_TOKEN"` },
      { label: 'Add a task', shown: `curl -s -X POST ${base}/tasks -H "Authorization: Bearer $HELM_TOKEN" -H 'content-type: application/json' -d '{"text":"Ring the plumber","scheduled":"${this.host.today()}","part":"afternoon"}'`, copy: `curl -s -X POST ${base}/tasks -H "Authorization: Bearer $HELM_TOKEN" -H 'content-type: application/json' -d '{"text":"Ring the plumber","scheduled":"${this.host.today()}","part":"afternoon"}'` },
    ];
    const exList = g.content.createEl('div', { cls: 'helm-api-examples' });
    for (const ex of examples) {
      const row = exList.createEl('div', { cls: 'helm-api-ex' });
      row.createEl('span', { cls: 'helm-api-ex-label', text: ex.label });
      row.createEl('code', { cls: 'helm-api-ex-code', text: ex.shown });
      const copy = row.createEl('button', { text: 'Copy' });
      copy.addEventListener('click', () => { void navigator.clipboard.writeText(ex.copy); new Notice(`${ex.label} — copied.`); });
    }
    g.content.createEl('p', { cls: 'helm-hint', text: 'Every route is listed in docs/api.md in the Helm repository; the “From your phone” section there covers Tailscale and HTTPS.' });
  }

  private renderAbout(body: HTMLElement): void {
    const m = this.host.manifest;
    const about = this.group(body, { icon: 'compass', title: `Helm ${m.version}`, subtitle: m.description });
    this.note(about.content, 'Helm plans your days from the notes you already keep: daily notes hold the plan, project notes hold the work, periodic notes hold the goals. Everything it writes is plain Obsidian Tasks markdown.');
    const cmds: [string, string][] = [['Open Helm', 'the view — Today, Calendar, Projects, Inbox, Review, Horizons, Dashboard'], ['Capture', 'one line in, a task out — dates, !priority, @Project, ~effort, times'], ['Plan today / Wrap up today', 'the morning and evening rituals'], ['Move recurring tasks to their next date', 'tidy spawned recurrences in one go'], ['New project / New habit', 'the click-driven forms']];
    const list = about.content.createDiv({ cls: 'helm-about-commands' });
    for (const [name, desc] of cmds) { const row = list.createDiv({ cls: 'helm-about-command' }); row.createSpan({ cls: 'helm-about-command-name', text: name }); row.createSpan({ cls: 'helm-about-command-desc', text: desc }); }
    new Setting(about.content).setName('Re-index the vault').setDesc('Rebuild Helm’s picture of projects, tasks, habits and goals from disk.').addButton((b) => b.setButtonText('Re-index').onClick(() => { this.host.onSettingsChanged(); }));
    new Setting(about.content).setName('Reset to defaults').setDesc('Puts every setting back to its default. Your notes are not touched.').addButton((b) => b.setButtonText('Reset').setWarning().onClick(() => { Object.assign(this.host.settings, DEFAULT_SETTINGS, { excludePaths: [...DEFAULT_SETTINGS.excludePaths], extraFolders: [...DEFAULT_SETTINGS.extraFolders] }); void this.save().then(() => { this.active = 'setup'; this.display(); }); }));
    void TFile;
  }
}
