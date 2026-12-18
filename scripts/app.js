const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;
import { buildLegendaryResistanceItem, stripPhantomUseConsumption } from "./feature-payload.js";
import { EffectCreatorApp } from "./effect-creator.js";
import { attachStepper } from "./ui/stepper.js";
import { CR_TABLE, DIFFICULTY_LABELS, crLabel, difficultyOf, suggestCR, statsForCR, estimateCR, attackFloor, partyBudget, crRow } from "./encounter-math.js";

// ────────────────────────────────────────────────────────────────────────────
// Preset effect templates
// ────────────────────────────────────────────────────────────────────────────
const EFFECT_PRESETS = {
  burning: {
    name: "Burning", img: "icons/magic/fire/flame-burning-orange.webp",
    effectType: "overtime", turn: "end",
    hasDamage: true, damageRoll: "1d6", damageType: "fire", damageOnSave: "nodamage",
    hasSave: true, saveAbility: "dex", saveDC: "14", saveCount: "1",
    statuses: ["burning"], flags: []
  },
  poison: {
    name: "Poisoned", img: "icons/magic/unholy/strike-beam-blood-red-purple.webp",
    effectType: "overtime", turn: "end",
    hasDamage: true, damageRoll: "2d6", damageType: "poison", damageOnSave: "halfdamage",
    hasSave: true, saveAbility: "con", saveDC: "14", saveCount: "1",
    statuses: ["poisoned"], flags: []
  },
  regen: {
    name: "Regeneration", img: "icons/magic/life/heart-cross-strong-green.webp",
    effectType: "overtime", turn: "start",
    hasDamage: true, damageRoll: "10", damageType: "healing", damageOnSave: "nodamage",
    hasSave: false, statuses: [], flags: []
  },
  prone: {
    name: "Prone", img: "icons/svg/falling.svg",
    effectType: "passive",
    hasDamage: false, hasSave: false,
    statuses: ["prone"],
    flags: [
      { type: "grants.advantage", roll: "attack.mwak", mode: "OVERRIDE" },
      { type: "disadvantage", roll: "attack.all", mode: "OVERRIDE" }
    ]
  },
  stunned: {
    name: "Stunned", img: "icons/svg/stoned.svg",
    effectType: "passive",
    hasDamage: false, hasSave: false,
    statuses: ["stunned"],
    flags: [
      { type: "grants.advantage", roll: "attack.all", mode: "OVERRIDE" },
      { type: "fail", roll: "save.str", mode: "OVERRIDE" },
      { type: "fail", roll: "save.dex", mode: "OVERRIDE" }
    ]
  },
  frightened: {
    name: "Frightened", img: "icons/magic/unholy/orb-shadow-purple.webp",
    effectType: "passive",
    hasDamage: false, hasSave: false,
    statuses: ["frightened"],
    flags: [
      { type: "disadvantage", roll: "attack.all", mode: "OVERRIDE" }
    ]
  },
  hold: {
    name: "Hold Person", img: "icons/magic/control/debuff-chains-ropes-blue.webp",
    effectType: "overtime", turn: "end",
    hasDamage: false,
    hasSave: true, saveAbility: "wis", saveDC: "@attributes.spelldc", saveCount: "1",
    statuses: ["paralyzed"], flags: []
  }
};

const DAMAGE_TYPES = ["acid","bludgeoning","cold","fire","force","healing","lightning","necrotic","piercing","poison","psychic","radiant","slashing","thunder"];
const ABILITY_OPTS = { str:"Strength", dex:"Dexterity", con:"Constitution", int:"Intelligence", wis:"Wisdom", cha:"Charisma" };
const STATUS_LIST = ["blinded","charmed","deafened","exhaustion","frightened","grappled","incapacitated","invisible","paralyzed","petrified","poisoned","prone","restrained","stunned","unconscious","burning","bleeding","poisoned"];
const FLAG_TYPES = ["advantage","disadvantage","noAdvantage","noDisadvantage","critical","noCritical","fail","success","grants.advantage","grants.disadvantage","magicResistance","superSaver"];
const ROLL_CATEGORIES = [
  "attack.all","attack.mwak","attack.rwak","attack.msak","attack.rsak",
  "save.all","save.str","save.dex","save.con","save.int","save.wis","save.cha",
  "ability.all","ability.str","ability.dex","ability.con","ability.int","ability.wis","ability.cha",
  "skill.all","skill.acr","skill.ani","skill.arc","skill.ath","skill.dec","skill.his","skill.ins","skill.itm","skill.inv","skill.med","skill.nat","skill.prc","skill.prf","skill.per","skill.rel","skill.slt","skill.ste","skill.sur"
];
const EXPIRY_TRIGGERS = [
  { id:"1Attack", label:"After 1 Attack" }, { id:"1Action", label:"After 1 Action" },
  { id:"1Hit", label:"After Next Hit" }, { id:"isAttacked", label:"When Attacked" },
  { id:"isHit", label:"When Hit" }, { id:"isDamaged", label:"When Damaged" },
  { id:"isSave", label:"After Any Save" }, { id:"isSaveSuccess", label:"After Save Success" },
  { id:"isSaveFailure", label:"After Save Failure" }, { id:"isCheck", label:"After Any Check" }
];

export class CharCreatorApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "forge-char-creator-app",
    classes: ["forge-char-creator", "standard-form"],
    title: "Forge Character Wizard",
    position: { width: 780, height: 640 },
    window: { icon: "fas fa-user-plus", resizable: true },
    actions: { 
      createNPC: CharCreatorApp.#onCreateNPC,
      createNewFeature: function() { this.#openEffectCreator(); }
    }
  };

  static PARTS = {
    form: {
      template: "./modules/forge-char-creator/templates/char-creator.hbs",
      scrollable: [".forge-form-body"]
    }
  };

  // ── State ──────────────────────────────────────────────────────────────────
  selectedItems = new Map();   // UUID → { name, img }
  #descCache = new Map();      // UUID → plain-text description preview ("" if none)
  #descTimer = null;           // hover debounce handle
  #stepper = null;             // step navigation (scripts/ui/stepper.js)
  #creating = false;           // guards double submit (Ctrl+Enter twice / double click)

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    context.message = "Create a new Character or Creature using the wizard.";
    context.abilities = { str:"STR", dex:"DEX", con:"CON", int:"INT", wis:"WIS", cha:"CHA" };
    // Provide a simple array generator for Handlebars to build the 1-20 level dropdown
    context.range = (start, end) => Array.from({length: (end - start + 1)}, (v, k) => k + start);
    context.folders = CharCreatorApp.#folderOptions();
    context.party = CharCreatorApp.#partyDefaults();
    context.difficulties = DIFFICULTY_LABELS;
    context.crOptions = CR_TABLE.map(r => ({ value: r.cr, label: crLabel(r.cr) }));
    return context;
  }

  /** Party prefill: players' assigned characters (else player-owned ones), count + highest level. Fallback 4 × level 1. */
  static #partyDefaults() {
    const assigned = new Set(game.users.filter(u => !u.isGM && u.character).map(u => u.character));
    // Owned fallback still lists wild-shape/polymorph copies; assigned characters don't.
    const pcs = assigned.size ? [...assigned] : game.actors.filter(a => a.type === "character" && a.hasPlayerOwner);
    if (!pcs.length) return { size: 4, level: 1 };
    const level = Math.max(...pcs.map(a => Number(a.system.details?.level) || 1));
    return { size: pcs.length, level: Math.min(20, Math.max(1, level)) };
  }

  /** Ability spread + AC offset per archetype at a level. AC offset stays within ±1 so it never moves the CR. */
  static #archetype(arch, lvl) {
    const a = { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 };
    let spell = "", acOffset = 0;
    if (arch === "warrior") {
      acOffset = 1;
      a.str = Math.min(22, 15 + Math.floor(lvl / 3));
      a.dex = Math.min(14, 10 + Math.floor(lvl / 5));
      a.con = Math.min(20, 14 + Math.floor(lvl / 4));
      a.wis = 12;
    } else if (arch === "rogue") {
      a.dex = Math.min(22, 16 + Math.floor(lvl / 3));
      a.con = Math.min(16, 12 + Math.floor(lvl / 4));
      a.int = 12; a.cha = 12; a.str = 8;
    } else if (arch.startsWith("mage_") || arch === "cleric_wis") {
      acOffset = arch === "cleric_wis" ? 0 : -1;
      a.dex = Math.min(16, 12 + Math.floor(lvl / 4));
      a.con = Math.min(18, 12 + Math.floor(lvl / 4));
      a.str = 8;
      const main = Math.min(24, 16 + Math.floor(lvl / 3));
      if (arch === "mage_int") { a.int = main; a.wis = 14; spell = "int"; }
      else if (arch === "cleric_wis") { a.wis = main; a.cha = 12; spell = "wis"; }
      else { a.cha = main; a.int = 12; a.wis = 12; spell = "cha"; }
    }
    return { abilities: a, spell, acOffset };
  }

  static #FOLDER_KEY = "forge-char-creator.lastActorFolder";
  static #NEW_FORGE_FOLDER = "__forge";

  /** Actor folders as an indented tree. Default: last used, else "Forge Creations" (made on create if missing). */
  static #folderOptions() {
    const all = game.folders.filter(f => f.type === "Actor");
    const byParent = (id) => all.filter(f => (f.folder?.id ?? null) === id)
      .sort((a, b) => (a.sort - b.sort) || a.name.localeCompare(b.name));
    const opts = [];
    const walk = (id, depth) => byParent(id).forEach(f => {
      opts.push({ id: f.id, label: `${"\u00A0\u00A0".repeat(depth)}${depth ? "└ " : ""}${f.name}` });
      walk(f.id, depth + 1);
    });
    walk(null, 0);
    if (!all.some(f => f.name === "Forge Creations"))
      opts.unshift({ id: CharCreatorApp.#NEW_FORGE_FOLDER, label: "Forge Creations (new)" });
    opts.push({ id: "", label: "(no folder)" });
    let last = null;
    try { last = localStorage.getItem(CharCreatorApp.#FOLDER_KEY); } catch {}
    const pick = opts.find(o => last !== null && o.id === last)
      ?? opts.find(o => all.find(f => f.id === o.id)?.name === "Forge Creations")
      ?? opts[0];
    pick.selected = true;
    return opts;
  }

  // ── Render hooks ──────────────────────────────────────────────────────────
  _onRender(context, options) {
    super._onRender(context, options);

    // ── Challenge: difficulty ↔ CR ↔ stats, both ways ───────────────────────
    // Pick difficulty/CR/archetype → fill stats. Edit stats → CR + difficulty re-estimated.
    const q = (id) => this.element.querySelector(`#${id}`);
    const ABIL = ["str", "dex", "con", "int", "wis", "cha"];
    if (q("cr") && q("difficulty")) {
      const party = () => ({ size: q("partySize").value, level: q("partyLevel").value, copies: q("monsterCopies").value });
      const refresh = () => {
        const cr = estimateCR({
          hp: q("hp").value, ac: q("ac").value, spellcasting: q("spellcasting").value,
          abilities: Object.fromEntries(ABIL.map(k => [k, q(`ability-${k}`).value]))
        });
        const p = party(), r = crRow(cr), b = partyBudget(p.size, p.level);
        q("cr").value = String(cr);
        q("difficulty").value = difficultyOf(cr, p);
        const n = Math.max(1, parseInt(p.copies) || 1);
        q("encounterHint").textContent =
          `${(r.xp * n).toLocaleString()} XP${n > 1 ? ` (${n}×)` : ""} vs budget ${b.low.toLocaleString()} / ${b.moderate.toLocaleString()} / ${b.high.toLocaleString()}`
          + ` · aim: +${r.atk} to hit, ${r.dmgMin}–${r.dmgMax} dmg/round, save DC ${r.dc}`;
      };
      const fill = (cr) => {
        const arch = q("charArchetype").value;
        const lvl = Math.min(20, Math.max(1, Math.round(Number(cr))));
        const setVal = (id, val) => { const el = q(id); if (el) el.value = val; };
        const { ac, hp } = statsForCR(cr);
        let acOffset = 0;
        if (arch !== "custom") {
          const t = CharCreatorApp.#archetype(arch, lvl);
          acOffset = t.acOffset;
          for (const k of ABIL) setVal(`ability-${k}`, t.abilities[k]);
          setVal("spellcasting", t.spell);
          if (t.spell) setVal("spellLevel", lvl);
        }
        // Main attack stat must reach the CR's to-hit, or the estimate (and the dropdowns) slide back down.
        const spell = q("spellcasting").value;
        const key = spell || (Number(q("ability-dex").value) > Number(q("ability-str").value) ? "dex" : "str");
        setVal(`ability-${key}`, attackFloor(cr, q(`ability-${key}`).value));
        setVal("ac", ac + acOffset); setVal("hp", hp);
        refresh();
      };
      q("difficulty").addEventListener("change", () => fill(suggestCR(q("difficulty").value, party())));
      q("cr").addEventListener("change", () => fill(Number(q("cr").value)));
      q("charArchetype").addEventListener("change", () => fill(Number(q("cr").value)));
      for (const id of ["partySize", "partyLevel", "monsterCopies", "hp", "ac", "spellcasting", ...ABIL.map(k => `ability-${k}`)])
        q(id)?.addEventListener(id === "partyLevel" || id === "spellcasting" ? "change" : "input", refresh);
      fill(suggestCR("moderate", party()));
    }

    // Portrait preview
    const fileInput = this.element.querySelector("#portraitUpload");
    if (fileInput) {
      fileInput.addEventListener("change", (e) => {
        const f = e.target.files[0];
        if (f) {
          const preview = this.element.querySelector("#portraitPreview");
          if (preview) preview.src = URL.createObjectURL(f);
        }
      });
    }

    // Aura ring toggle
    const enableAura = this.element.querySelector("#enableAura");
    const auraOptions = this.element.querySelector("#auraOptions");
    const auraColor = this.element.querySelector("#auraColor");
    const auraColorText = this.element.querySelector("#auraColorText");
    
    if (enableAura && auraOptions) {
      enableAura.addEventListener("change", (e) => {
        auraOptions.style.display = e.target.checked ? "flex" : "none";
      });
    }
    if (auraColor && auraColorText) {
      auraColor.addEventListener("input", (e) => auraColorText.value = e.target.value);
    }

    // Item search on "form" tab
    const searchInput = this.element.querySelector("#itemSearchQuery");
    if (searchInput) {
      const searchResults = this.element.querySelector("#itemSearchResults");
      const selectedBin = this.element.querySelector("#selectedItemsBin");

      this.#renderSelectedItems(selectedBin);

      let timeout = null;
      searchInput.addEventListener("input", (e) => {
        clearTimeout(timeout);
        timeout = setTimeout(() => this.#performSearch(e.target.value, searchResults, selectedBin, searchInput), 300);
      });
      document.addEventListener("click", (e) => {
        if (!searchInput.contains(e.target) && !searchResults.contains(e.target))
          searchResults.style.display = "none";
      });
      searchInput.addEventListener("focus", () => {
        if (searchResults.children.length > 0 && searchInput.value.length > 0)
          searchResults.style.display = "block";
      });
      searchInput.addEventListener("keydown", (e) => {
        const items = Array.from(searchResults.querySelectorAll("li[data-uuid]"));
        if (e.key === "Escape") {
          // An open dropdown eats Esc; otherwise Esc falls through (Foundry closes the window).
          if (searchResults.style.display !== "none") { e.preventDefault(); e.stopPropagation(); }
          searchResults.style.display = "none";
          return;
        }
        if (items.length === 0 || searchResults.style.display === "none") return;
        const activeIndex = items.findIndex(li => li.classList.contains("active"));
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const next = e.key === "ArrowDown"
            ? (activeIndex + 1) % items.length
            : (activeIndex <= 0 ? items.length - 1 : activeIndex - 1);
          items.forEach(li => li.classList.remove("active"));
          items[next].classList.add("active");
          items[next].scrollIntoView({ block: "nearest" });
          this.#queueDescription(items[next]);
        } else if (e.key === "Enter" && !e.ctrlKey) {  // Ctrl+Enter = create (stepper), not "add item"
          e.preventDefault();
          if (activeIndex >= 0) this.#selectSearchResult(items[activeIndex], searchResults, selectedBin, searchInput);
        }
      });

      // Drag & Drop
      selectedBin.addEventListener("dragenter", (e) => { e.preventDefault(); selectedBin.classList.add("drag-hover"); });
      selectedBin.addEventListener("dragover", (e) => { e.preventDefault(); });
      selectedBin.addEventListener("dragleave", (e) => { e.preventDefault(); selectedBin.classList.remove("drag-hover"); });
      selectedBin.addEventListener("drop", async (e) => {
        e.preventDefault();
        selectedBin.classList.remove("drag-hover");
        try {
          const dragData = JSON.parse(e.dataTransfer.getData("text/plain"));
          if (dragData.type !== "Item" || !dragData.uuid) return;
          const itemDoc = await fromUuid(dragData.uuid);
          if (!itemDoc) return;
          this.selectedItems.set(dragData.uuid, { name: itemDoc.name, img: itemDoc.img || "icons/svg/item-bag.svg" });
          await this.#loadDescription(dragData.uuid);
          this.#renderSelectedItems(selectedBin);
        } catch(err) { console.warn("Forge Creator | drag drop error", err); }
      });
    }

    // ── Steps + keyboard (Alt+Shift+←/→, Alt+Shift+1..4, Ctrl+Enter) ────────────────────
    this.#stepper = attachStepper(this.element.querySelector("form"), {
      onCreate: () => this.element.querySelector("[data-action='createNPC']")?.click()
    });
  }

  // ── Compendium Search ───────────────────────────────────────────────────────────

  async #performSearch(query, resultsList, selectedBin, searchInput) {
    query = query.toLowerCase().trim();
    if (query.length === 0) { resultsList.style.display = "none"; resultsList.innerHTML = ""; return; }

    const itemPacks = game.packs.filter(p => p.documentName === "Item");
    let matches = [];
    for (const pack of itemPacks) {
      const index = await pack.getIndex({ fields: ["name", "img", "type"] });
      for (const entry of index) {
        if (entry.name.toLowerCase().includes(query)) {
          matches.push({ uuid: `Compendium.${pack.metadata.id}.Item.${entry._id}`, name: entry.name, img: entry.img || "icons/svg/item-bag.svg", type: entry.type || "", packTitle: pack.title });
        }
      }
    }
    matches.sort((a, b) => a.name.localeCompare(b.name));
    matches = matches.slice(0, 50);

    if (matches.length === 0) {
      resultsList.innerHTML = `<li style="pointer-events:none; color:gray;">No items found.</li>`;
    } else {
      resultsList.innerHTML = matches.map(m => `
        <li data-uuid="${m.uuid}" data-name="${m.name}" data-img="${m.img}" data-pack="${m.packTitle}">
          <img src="${m.img}" alt="${m.name}">
          <div class="item-body">
            <div class="item-head">
              <span class="item-name">${m.name}</span>
              ${m.type ? `<span class="item-type">${m.type}</span>` : ""}
              <span class="compendium-name">(${m.packTitle})</span>
            </div>
            <div class="item-desc" data-loaded="0"></div>
          </div>
        </li>`).join("");
      resultsList.querySelectorAll("li[data-uuid]").forEach(li => {
        li.addEventListener("click", () => this.#selectSearchResult(li, resultsList, selectedBin, searchInput));
        // Descriptions are NOT in the compendium index — load the full document
        // lazily on hover/focus, debounced, and cache it for the session.
        const queue = () => this.#queueDescription(li);
        li.addEventListener("mouseenter", queue);
        li.addEventListener("focus", queue);
      });
      // Fill the first few rows without waiting for a hover, so the list is
      // informative on sight. Search itself is 300ms-debounced, so this is bounded.
      for (const li of Array.from(resultsList.querySelectorAll("li[data-uuid]")).slice(0, 5)) {
        this.#fillDescription(li);
      }
    }
    resultsList.style.display = "block";
  }

  /**
   * Debounced trigger for #fillDescription so sweeping the mouse down the list
   * does not load every matched document.
   */
  #queueDescription(li) {
    if (!li) return;
    const target = li.querySelector(".item-desc");
    if (!target || target.dataset.loaded === "1") return;
    if (this.#descTimer) clearTimeout(this.#descTimer);
    this.#descTimer = setTimeout(() => this.#fillDescription(li), 150);
  }

  async #fillDescription(li) {
    const target = li?.querySelector(".item-desc");
    if (!target || target.dataset.loaded === "1") return;
    const uuid = li.dataset.uuid;
    target.dataset.loaded = "1";
    if (!this.#descCache.has(uuid)) target.textContent = "Loading…";
    const text = await this.#loadDescription(uuid);
    // The list may have been re-rendered while we awaited.
    if (!target.isConnected) return;
    target.textContent = text;
    target.classList.toggle("empty", !text);
    if (!text) target.textContent = "(no description)";
  }

  /**
   * Full document load — descriptions are not carried by the compendium index,
   * so there is no `fields` list that can avoid this. Cached per wizard session.
   * @returns {Promise<string>} plain-text preview, "" when the item has none
   */
  async #loadDescription(uuid) {
    if (this.#descCache.has(uuid)) return this.#descCache.get(uuid);
    let text = "";
    try {
      const doc = await fromUuid(uuid);
      const raw = doc?.system?.description?.value ?? "";
      if (raw) {
        const enricher = foundry.applications?.ux?.TextEditor?.implementation ?? TextEditor;
        const html = await enricher.enrichHTML(raw, { async: true });
        text = new DOMParser().parseFromString(html, "text/html").body.textContent
          .replace(/\s+/g, " ").trim();
      }
    } catch (err) {
      console.warn("Forge Creator | description load failed", uuid, err);
    }
    this.#descCache.set(uuid, text);
    return text;
  }

  #selectSearchResult(li, resultsList, selectedBin, searchInput) {
    this.selectedItems.set(li.dataset.uuid, { name: li.dataset.name, img: li.dataset.img });
    this.#loadDescription(li.dataset.uuid).then(() => this.#renderSelectedItems(selectedBin));
    this.#renderSelectedItems(selectedBin);
    resultsList.style.display = "none";
    searchInput.value = "";
  }

  #renderSelectedItems(container) {
    if (!container) return;
    if (this.selectedItems.size === 0) {
      container.innerHTML = `<span class="empty-bin-msg" style="color:var(--color-text-light-5); font-style:italic; font-size:0.9em;">No items selected.</span>`;
      return;
    }
    container.innerHTML = Array.from(this.selectedItems.entries()).map(([uuid, data]) => `
      <div class="item-pill" title="${(this.#descCache.get(uuid) || "").replace(/"/g, "&quot;")}">
        <img src="${data.img}" alt="${data.name}">
        <span>${data.name}</span>
        <span class="remove-btn" data-uuid="${uuid}">×</span>
      </div>`).join("");
    container.querySelectorAll(".remove-btn").forEach(btn => {
      btn.addEventListener("click", () => { this.selectedItems.delete(btn.dataset.uuid); this.#renderSelectedItems(container); });
    });
  }


  // ── Compendium Creation ───────────────────────────────────────────────────
  #openEffectCreator() {
    const app = new EffectCreatorApp(
      { window: { title: "Create Feature for NPC" } },
      { kind: "attack", isLocked: true },
      async (savedItem) => {
        this.selectedItems.set(savedItem.uuid, { name: savedItem.name, img: savedItem.img });
        this.#loadDescription(savedItem.uuid).then(() => this.#renderSelectedItems(this.element.querySelector("#selectedItemsBin")));
        this.#renderSelectedItems(this.element.querySelector("#selectedItemsBin"));
        await app.close();
        // Keep the keyboard flow going: back to the search box for the next feature.
        if (!this.rendered) return;
        this.#stepper?.go("features", { focus: false });
        this.element.querySelector("#itemSearchQuery")?.focus();
      }
    );
    app.render(true);
  }

  // ── NPC Creation ──────────────────────────────────────────────────────────
  static async #onCreateNPC(event, target) {
    const form = target.closest("form") ?? target.closest(".forge-char-creator-content");
    // Standard DOM FormData natively intercepts all inputs identically across V12/V13
    const fd = new FormData(form);
    const data = {};
    for (const [k, v] of fd.entries()) data[k] = v;
    
    // Explicitly parse the abilities dict rather than trusting expandObject which fails dynamically
    data.abilities = {
      str: parseInt(data["abilities.str"]) || 10,
      dex: parseInt(data["abilities.dex"]) || 10,
      con: parseInt(data["abilities.con"]) || 10,
      int: parseInt(data["abilities.int"]) || 10,
      wis: parseInt(data["abilities.wis"]) || 10,
      cha: parseInt(data["abilities.cha"]) || 10
    };

    // ApplicationV2 binds actions to the app instance. The id lookup is only a fallback:
    // with two wizard windows open it would find the wrong (or no) one.
    const instance = this instanceof CharCreatorApp ? this : foundry.applications.instances.get("forge-char-creator-app");

    if (!instance) {
      ui.notifications.error("Could not find CharCreatorApp instance.");
      return;
    }

    await instance._createNPC(data);
  }

  async _createNPC(data) {
    if (this.#creating) return;
    this.#creating = true;
    try { await this.#createNPC(data); } finally { this.#creating = false; }
  }

  // The typed AC is the statblock's final AC. Equipped armor, shields and item effects
  // (Ring of Protection…) would otherwise stack on top of it. Prefer letting the armor
  // drive AC when it lands on the same number (unequip then behaves); else keep the typed
  // AC exact by offsetting the natural base. Returns what it did (tests + notification).
  static async reconcileAc(npc, typedAc) {
    const ac = () => npc.system.attributes.ac.value;
    if (!Number.isFinite(typedAc)) return "unchanged";
    const armorTypes = CONFIG.DND5E.armorTypes;
    const wearsArmor = npc.itemTypes.equipment.some(i => i.system.equipped
      && i.system.type.value in armorTypes && i.system.type.value !== "shield");
    // Armor that reproduces the typed AC wins even when natural already matches:
    // then unequipping / swapping the armor changes AC as it should.
    if (wearsArmor && npc.system.attributes.ac.calc !== "default") {
      await npc.update({ "system.attributes.ac.calc": "default" });
      if (ac() === typedAc) {
        ui.notifications.info(`${npc.name}: AC ${typedAc} now comes from its equipped armor.`);
        return "armor";
      }
      await npc.update({ "system.attributes.ac.calc": "natural" });
    }
    const diff = ac() - typedAc;
    if (!diff) return "unchanged";
    await npc.update({ "system.attributes.ac.flat": npc.system.attributes.ac.flat - diff });
    ui.notifications.info(`${npc.name}: AC kept at ${typedAc} — equipped items add ${diff > 0 ? "+" : ""}${diff}, natural base adjusted.`);
    return "offset";
  }

  async #createNPC(data) {
    let folderId = data.actorFolder ?? CharCreatorApp.#NEW_FORGE_FOLDER;
    if (folderId === CharCreatorApp.#NEW_FORGE_FOLDER) {
      const folderName = "Forge Creations";
      const folder = game.folders.find(f => f.name === folderName && f.type === "Actor")
        ?? await Folder.create({ name: folderName, type: "Actor" });
      folderId = folder.id;
    }
    try { localStorage.setItem(CharCreatorApp.#FOLDER_KEY, folderId); } catch {}

    let portraitPath = "icons/svg/mystery-man.svg";
    let tokenPath = "icons/svg/mystery-man.svg";

    const fileInput = this.element?.querySelector("#portraitUpload");
    const file = fileInput?.files[0];
    if (file) {
      try {
        const img = new Image();
        img.src = URL.createObjectURL(file);
        await new Promise(resolve => img.onload = resolve);
        const targetDir = "forge-creations/images";
        try { await FilePicker.browse("data", targetDir); } catch {
          try { await FilePicker.createDirectory("data", "forge-creations"); } catch {}
          try { await FilePicker.createDirectory("data", targetDir); } catch {}
        }
        const safeName = file.name.replace(/[^a-zA-Z0-9.-]/g, '_');
        const portraitResult = await FilePicker.upload("data", targetDir, file, {});
        if (portraitResult?.path) portraitPath = portraitResult.path;

        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");
        const size = 256;
        canvas.width = canvas.height = size;
        const scale = Math.max(size / img.width, size / img.height);
        const x = (size / 2) - (img.width / 2) * scale;
        const y = (size / 2) - (img.height / 2) * scale;
        ctx.beginPath(); ctx.arc(size/2, size/2, (size/2)-10, 0, Math.PI*2); ctx.closePath(); ctx.save(); ctx.clip();
        ctx.drawImage(img, x, y, img.width * scale, img.height * scale); ctx.restore();
        const ringImg = new Image();
        ringImg.crossOrigin = "Anonymous"; // Fix for The Forge CDN Tainted Canvas
        ringImg.src = "modules/forge-char-creator/assets/token-ring.svg";
        await new Promise(resolve => ringImg.onload = resolve);
        ctx.drawImage(ringImg, 0, 0, size, size);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/webp", 0.9));
        const tokenFile = new File([blob], `token-${safeName.replace(/\.[^/.]+$/, "")}.webp`, { type: "image/webp" });
        const tokenResult = await FilePicker.upload("data", targetDir, tokenFile, {});
        if (tokenResult?.path) tokenPath = tokenResult.path;
      } catch(e) {
        console.warn("Forge Creator | Image processing failed", e);
        ui.notifications.warn("Image upload failed, using default.");
      }
    }

    const actorName = data.charName || "Unnamed Creature";
    const legresMax = Math.min(5, Math.max(0, parseInt(data.legres) || 0));
    const actorData = {
      name: actorName, type: "npc", folder: folderId || null, img: portraitPath,
      prototypeToken: {
        name: actorName, texture: { src: tokenPath },
        disposition: parseInt(data.disposition) || CONST.TOKEN_DISPOSITIONS.HOSTILE,
        actorLink: data.linkActorData === "on",
        flags: {}
      },
      system: {
        traits: { size: data.size || "med" },
        attributes: {
          hp: { value: data.hp ?? 10, max: data.hp ?? 10 },
          ac: { flat: data.ac ?? 10, calc: "natural" },
          spellcasting: data.spellcasting || "",
          spell: { level: parseInt(data.spellLevel) || 0 },
          movement: {
            walk: parseInt(data["movement.walk"]) || 0, fly: parseInt(data["movement.fly"]) || 0,
            swim: parseInt(data["movement.swim"]) || 0, climb: parseInt(data["movement.climb"]) || 0,
            burrow: parseInt(data["movement.burrow"]) || 0, hover: data["movement.hover"] === "on", units: "ft"
          }
        },
        details: { cr: Number(data.cr) || 0 },
        resources: {
          legact: { max: Math.min(5, Math.max(0, parseInt(data.legact) || 0)), spent: 0 },
          legres: { max: legresMax, spent: 0 }
        },
        abilities: {
          str: { value: data.abilities?.str ?? 10 }, dex: { value: data.abilities?.dex ?? 10 },
          con: { value: data.abilities?.con ?? 10 }, int: { value: data.abilities?.int ?? 10 },
          wis: { value: data.abilities?.wis ?? 10 }, cha: { value: data.abilities?.cha ?? 10 }
        }
      }
    };

    if (data.enableAura === "on") {
      actorData.prototypeToken.flags["token-aura-ring"] = {
        "aura-rings": [
          {
            angle: 360,
            direction: 0,
            fill_colour: "#000000",
            fill_opacity: 0,
            hide: false,
            hover_only: false,
            id: 0,
            name: "New Aura Ring",
            radius: parseInt(data.auraRadius) || 20,
            respect_fog: true,
            stroke_close: false,
            stroke_colour: data.auraColor || "#ff0000",
            stroke_opacity: 0.75,
            stroke_weight: 4,
            use_grid_shapes: data.auraGrid === "on",
            visibility: data.auraVisibility || "PLAYER"
          }
        ]
      };
    }

    try {
      const npc = await Actor.create(actorData);
      const app = this;

      // Inject compendium items
      if (app?.selectedItems?.size > 0) {
        const docs = await Promise.all(Array.from(app.selectedItems.keys()).map(uuid => fromUuid(uuid)));
        const valid = docs.filter(i => i).map(i => {
          const obj = i.toObject();
          delete obj._id;     // Strip ID to prevent collision limits during creation
          delete obj.folder;  // Strip compendium folder IDs
          return stripPhantomUseConsumption(obj); // DDB weapons: attack usable once otherwise
        });
        if (valid.length > 0) await npc.createEmbeddedDocuments("Item", valid);
      }
      // midi-qol saves never reach dnd5e's native Resist button; this feature adds midi's prompt.
      if (legresMax > 0) await npc.createEmbeddedDocuments("Item", [buildLegendaryResistanceItem(legresMax)]);
      if (app?.selectedItems?.size > 0) await CharCreatorApp.reconcileAc(npc, Number(actorData.system.attributes.ac.flat));

      ui.notifications.info(`Successfully created ${actorName}!`);
      if (app) app.close();
    } catch(err) {
      ui.notifications.error(`Failed to create Actor: ${err.message}`);
      console.error("Forge Character Creator | Error:", err);
    }
  }
}
