/**
 * Bilingual UI dictionary and built-in language name localiser (EN / UK).
 * Loaded as a classic browser script (window.FeriaI18n) and testable in Node.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FeriaI18n = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const LS_KEY = 'feria_ui_lang';

  const BUILTIN_LANG_EN = {
    common: 'Common',
    elvish: 'Elvish',
    dwarvish: 'Dwarvish',
    gnomish: 'Gnomish',
    draconic: 'Draconic',
    infernal: 'Infernal',
    abyssal: 'Abyssal',
    druidic: 'Druidic',
    primordial: 'Primordial',
    deep_speech: 'Deep Speech',
    celestial: 'Celestial',
    thieves_cant: "Thieves' Cant",
    undercommon: 'Undercommon',
    kiros_ancient: 'Kiros Ancient',
    niman_cipher: 'Niman Imperial Cipher',
    steppe_turs: 'Steppe Turs Dialect',
    unknown: 'Unknown language',
    whisper: 'Secret whisper'
  };

  const BUILTIN_LANG_UK = {
    common: 'Загальна',
    elvish: 'Ельфійська',
    dwarvish: 'Дворфійська',
    gnomish: 'Гномська',
    draconic: 'Драконяча',
    infernal: 'Інфернальна',
    abyssal: 'Абіссальна',
    druidic: 'Друїдична',
    primordial: 'Первинна',
    deep_speech: 'Глибинна мова',
    celestial: 'Небесна',
    thieves_cant: 'Злодійський жаргон',
    undercommon: 'Підземна загальна',
    kiros_ancient: 'Давня мова Кіросу',
    niman_cipher: 'Імперський Шифр Німану',
    steppe_turs: 'Степова говірка Турсу',
    unknown: 'Невідома мова',
    whisper: 'Таємний шепіт'
  };

  const DICTS = {
    en: {
      page_title: 'Feria Polyglot — Codex of Tongues',
      lobby_subtitle: 'Voice routing, telepathy whispers, and runic chronicle for Feria',
      lobby_pick_hero: 'Choose your hero',
      lobby_pick_hint: 'Select a character seal to enter the voice hall',
      lobby_or: 'or',
      lobby_dm_seat: 'Game Master Seat',
      lobby_dm_hint: 'Manage world languages, spells, scrolls, and the chronicle.',
      lobby_dm_hint_local: 'Manage world languages, spells, scrolls, and the chronicle. Local PIN: {pin}',
      lobby_dm_hint_env: 'Manage world languages, spells, scrolls, and the chronicle. PIN is configured by the server host.',
      lobby_dm_pin_placeholder: 'GM PIN',
      lobby_dm_enter: 'Enter as GM',
      lobby_online_pill: '● In room',
      lobby_waking: 'Server is waking up... please wait a few seconds.',
      lobby_load_error: 'Could not load the character roster from the server.',
      lobby_ws_waking: 'Server is waking up... retrying connection.',

      handout_default_title: 'Ancient Inscription',
      handout_scroll_default: 'Ancient Scroll / Inscription',
      close_btn: '✕ Close',
      handout_deciphered_words: 'Words deciphered: {pct}%',
      handout_translated_by: 'Translated by: {name}',
      handout_share_translation: 'Share translation with party',
      handout_delete: 'Delete inscription',

      lb_title_new: 'Feria Language & Cipher Builder',
      lb_title_edit: 'Edit language: {name}',
      lb_name_label: 'Language name',
      lb_name_placeholder: 'e.g. Tongue of the Shadow Seer',
      lb_origin_label: 'Origin',
      lb_origin_feria: 'World of Feria',
      lb_origin_standard: 'Standard D&D',
      lb_origin_exotic: 'Exotic D&D',
      lb_symbol_label: 'Glyph',
      lb_color_label: 'Color',
      lb_script_label: 'Chronicle script',
      lb_script_ancient: 'Kiros Ancient (ΑΒΓѢѦ)',
      lb_script_elvish: 'Elvish Script (αεηθλ)',
      lb_script_runic: 'Dwarvish Runes (ᚠᚢᚦᚨᚱ)',
      lb_script_infernal: 'Infernal Sigils (ΨΩ†‡∆)',
      lb_script_draconic: 'Draconic Marks (ΔΛΣᚠᚲ)',
      lb_script_druidic: 'Druidic Marks (ᚠᚦ❦✿)',
      lb_script_alien: 'Deep Glyphs (⊗⊕◈⌖)',
      lb_script_imperial: 'Imperial Cipher (⌸⌖⌬01A)',
      lb_script_steppe: 'Steppe Script (ҚҒҢӨ)',
      lb_script_cipher: "Thieves' Cipher (†§※◊)",
      lb_dsp_heading: 'Acoustic vocoder profile',
      lb_test_voice: 'Preview through my mic',
      lb_grain_label: 'Syllable grain',
      lb_pitch_label: 'Pitch & cadence',
      lb_formant_label: 'Formant shift',
      lb_sub_label: 'Demonic sub-octave',
      lb_ring_hz_label: 'Ring modulation',
      lb_ring_mix_label: 'Modulation depth',
      lb_reverb_label: 'Reverb tail',
      lb_chorus_label: 'Chorus width',
      lb_filter_type_label: 'Timbre filter',
      lb_filter_bandpass: 'Bandpass (Resonance)',
      lb_filter_lowshelf: 'Low Shelf (Deep Bass)',
      lb_filter_highshelf: 'High Shelf (Crystalline)',
      lb_filter_lowpass: 'Low Pass (Muffled)',
      lb_filter_allpass: 'Allpass (Neutral)',
      lb_filter_freq_label: 'Filter frequency',
      lb_known_chars_label: 'Characters fluent in this language',
      lb_delete_btn: 'Delete language',
      lb_cancel_btn: 'Cancel',
      lb_save_btn: 'Save language',
      lb_confirm_delete: 'Delete this language from the campaign?',
      lb_err_name_len: 'Language name must be between 1 and 80 characters.',

      hero_fallback: 'Hero',
      role_fallback: 'Role',
      dm_name: 'Game Master (GM)',
      dm_role_title: 'Keeper of all tongues',
      dm_short_title: 'Game Master',
      player_fallback: 'Player',
      you_suffix: '(You)',
      mic_toggle_title: 'Mute or unmute microphone',
      mic_label: 'Microphone',
      mic_enable: 'Enable mic',
      mic_muted: 'Muted',
      mic_meter_title: 'Microphone signal level and noise gate threshold',
      mic_gate_title: 'Noise gate threshold',
      mic_select_title: 'Choose microphone',
      mic_default_opt: 'Default microphone',
      mic_unavailable: 'Microphone unavailable (listener mode). Click Microphone to grant access or check HTTPS.',
      noise_gate_title: 'Suppresses room hum and keyboard clicks when you are not speaking',
      noise_gate_label: 'Noise gate',
      ai_denoise_title: 'Neural noise suppression (DeepFilterNet3 48 kHz / RNNoise) removes keyboard typing and mouse clicks even while you speak',
      ai_denoise_label: 'AI Denoise',
      ai_denoise_opt_dfn3: 'DeepFilterNet3 (Pro)',
      ai_denoise_opt_rnnoise: 'RNNoise (Light)',
      ai_denoise_opt_off: 'Off (Browser)',
      ai_denoise_status_loading: 'Loading…',
      ai_denoise_status_dfn3: 'DFN3 48k',
      ai_denoise_status_rnnoise: 'RNNoise',
      ai_denoise_status_off: 'Off',
      ai_denoise_overload_toast: 'DeepFilterNet3 CPU load high — switched to lightweight RNNoise.',
      atmo_title: 'Fluent listeners hear intelligible speech with subtle thematic coloration',
      atmo_label: 'Atmospheric timbre',
      dm_gibberish_title: 'Lets the GM temporarily hear non-Common speech as player gibberish',
      dm_gibberish_label: 'Hear gibberish like players',
      dm_record_title: 'Record clean session audio and speaker timeline',
      dm_record_start: 'Record session',
      dm_record_stop: 'Stop recording',
      dm_record_reminder_text: 'Session recording is off — start recording so the chronicle captures this game.',
      dm_record_reminder_start: 'Start recording',
      dm_record_reminder_dismiss: 'Dismiss',
      dm_record_saved: 'Session recording and speaker timeline saved ({audio})',
      dm_record_unsupported: 'Session recording is not supported in this browser.',
      dm_record_leave_warn: 'Session recording is active. Stop it before leaving so the file is saved.',
      dm_record_recovery_found: 'Unfinished session recording found ({started}, {mb} MB).',
      dm_record_recover_btn: 'Recover & download',
      dm_record_discard_btn: 'Discard',
      dm_record_recovered: 'Recovered session recording saved ({audio})',
      dm_record_pause_title: 'Pause or resume recording (Alt+P)',
      dm_record_pause: 'Pause',
      dm_record_resume: 'Resume',
      dm_record_saved_badge_title: 'Auto-saved in browser IndexedDB',
      dm_record_folder_btn: 'Save folder',
      dm_record_folder_title: 'Choose folder to save recordings directly',
      dm_record_folder_set: 'Recordings will save directly to: {name}',
      dm_record_folder_saved: 'Saved directly to {dir}: {audio}',
      dm_record_folder_fallback: 'Folder write failed — downloaded via browser instead',
      dm_marker_combat_title: 'Mark combat (Alt+1)',
      dm_marker_combat: 'Combat',
      dm_marker_loot_title: 'Mark loot (Alt+2)',
      dm_marker_loot: 'Loot',
      dm_marker_quest_title: 'Mark quest (Alt+3)',
      dm_marker_quest: 'Quest',
      dm_marker_important_title: 'Mark important moment (Alt+4)',
      dm_marker_important: 'Important',
      dm_marker_note_placeholder: 'Quick note (Enter or click tag)...',
      dm_marker_add_btn: '+ Pin',
      dm_marker_pinned: 'Marker pinned: {cat} ({time})',
      self_monitor_title: 'Hear your own processed voice in headphones',
      self_monitor_btn: 'Voice test',
      self_monitor_mode_title: 'Self-monitor preview mode',
      self_monitor_gibberish: 'Hear as Gibberish',
      self_monitor_atmo: 'Hear as Fluent',
      leave_title: 'Return to character selection',
      leave_btn: 'Leave',

      active_lang_prefix: 'Speaking now:',
      return_common: 'Return to Common',
      reply_prompt_default: 'Someone is addressing you in a shared tongue!',
      reply_prompt_msg: '<strong>{name}</strong> is speaking <strong>{icon} {lang}</strong>',
      reply_prompt_accept: 'Switch and reply in this tongue',

      whisper_active_prefix: 'Telepathic whisper to:',
      whisper_active_suffix: 'others cannot hear you',
      whisper_stop: 'End whisper',
      whisper_target_fallback: 'Listener',
      whisper_chat_placeholder: 'Send a telepathic whisper to {name}...',
      whisper_muted_status: 'Secret whisper (not for you)',
      whisper_to_me_suffix: ' (Whisper to you)',

      altar_status_foreign: 'Unlearned listeners hear vocoder syllables and see runic script',
      altar_status_common: 'Your voice carries freely — everyone at the table understands you',
      altar_reset: 'To Common',
      available_langs: 'Available languages',
      cat_standard: 'Standard tongues',
      cat_exotic: 'Exotic & arcane',
      cat_feria: 'Feria tongues & ciphers',
      lang_edit_title: 'Tune voice DSP and runes',
      understand_some: 'Fluent in {lang}: {names}',
      understand_none: 'Fluent in {lang}: nobody at the table',

      voice_hall: 'Voice Hall',
      session_connecting: 'Connecting...',
      session_reconnecting: 'Reconnecting...',
      session_reconnecting_attempt: 'Reconnecting... (attempt {n})',
      session_syncing: 'Syncing...',
      session_online: 'Connected',
      session_offline_left: 'Disconnected',
      session_offline_lost: 'Connection lost',
      session_lost_toast: 'Could not restore connection. Refresh the page.',
      voice_hall_hint: 'Unknown tongues are scrambled live and keep their name hidden',

      conn_connected: 'Direct link',
      conn_relay: 'Relay fallback',
      conn_reconnecting: 'Reconnecting...',
      conn_failed: 'No connection',
      conn_connecting: 'Connecting...',
      peer_whisper_btn: 'Whisper',
      peer_whisper_title: 'Telepathic whisper to this player only',
      peer_reconnect_title: 'Reconnect audio',
      peer_reconnect_toast: 'Reconnecting audio stream...',
      peer_mute_btn: 'Mute',
      peer_sound_btn: 'Sound',
      peer_sound_title: 'Mute or unmute this participant',
      peer_unknown_lang: '? Unknown language',

      dm_backup_default: 'A local campaign backup was found in your browser.',
      dm_backup_found: 'Browser backup found (messages: {msgs}, languages: {langs}, heroes: {chars}). Restore it to the server?',
      dm_restore_btn: 'Restore backup',
      dm_panel_title: 'Game Master Panel',
      dm_export_btn: 'Export JSON',
      dm_export_title: 'Download languages, characters, and chronicle as JSON',
      dm_import_btn: 'Import JSON',
      dm_import_title: 'Restore campaign state from a JSON file',
      dm_reset_dialogues: 'Reset all dialogues',
      dm_new_lang_btn: '+ New language / cipher',
      dm_dialogue_active: 'Dialogue: {lang}',
      dm_dialogue_start: 'Dialogue ({lang})',
      dm_delete_char_btn: 'Remove',
      dm_delete_char_title: 'Remove character',
      dm_confirm_delete_char: 'Remove character “{name}”?',
      dm_new_char_name: 'New hero name',
      dm_new_char_title: 'Title or class',
      dm_add_char_btn: '+ Add hero',
      dm_default_char_title: 'Adventurer',

      chat_title: 'Chronicle & Runic Inscriptions',
      chat_clear_title: 'Clear all chronicle messages',
      chat_clear_btn: 'Clear chronicle',
      chat_confirm_clear: 'Clear the entire message chronicle?',
      chat_empty: 'Messages and ancient inscriptions appear here. Text is sealed on the server per listener.',
      chat_send_handout: 'Send as Ancient Scroll or Inscription',
      chat_handout_placeholder: 'Scroll title (e.g. Obelisk in the Hold)',
      chat_input_placeholder: 'Write in the selected language or inscription text...',
      chat_send_btn: 'Send',
      chat_open_scroll: 'Open Scroll',
      chat_translate_party: 'Translate for party',
      chat_all_players: 'All players',
      chat_all_short: 'All',
      chat_reveal_title: 'Decipher {pct}%',
      chat_delete_btn: 'Delete',
      chat_delete_title: 'Delete message for everyone',
      chat_badge_telepathy: 'Telepathy',
      chat_badge_deciphered: 'Deciphered {pct}%',
      chat_badge_translated: 'Translated by: {name}',

      toast_no_ws: 'Not connected to server yet — try again in a moment.',
      toast_import_success: 'Campaign and chronicle restored from backup.',
      toast_import_bad_json: 'Could not read the backup JSON file.',
      toast_dialogue_on: 'GM enabled Dialogue Mode: you are now speaking {lang}.',
      toast_dialogue_off: 'Dialogue Mode ended — returned to Common.',
      toast_lang_created: 'Language “{name}” created and saved{note}.',
      toast_lang_updated: 'Language “{name}” updated and saved{note}.',
      toast_lang_deleted: 'Language “{name}” deleted{note}.',
      toast_local_cache_note: ' (local cache)'
    },

    uk: {
      page_title: 'Feria Polyglot — Кодекс Мов Ферії',
      lobby_subtitle: 'Магічний кодекс мов, шепоту та рунічних свитків світу Ферії',
      lobby_pick_hero: 'Оберіть свого героя',
      lobby_pick_hint: 'Натисніть на печатку персонажа, щоб увійти до голосової зали',
      lobby_or: 'або',
      lobby_dm_seat: 'Місце Майстра (ГМ)',
      lobby_dm_hint: 'Керування мовами світу, заклинаннями, свитками та хронікою.',
      lobby_dm_hint_local: 'Керування мовами світу, заклинаннями, свитками та хронікою. Локальний код: {pin}',
      lobby_dm_hint_env: 'Керування мовами світу, заклинаннями, свитками та хронікою. Код Майстра задано адміністратором сервера.',
      lobby_dm_pin_placeholder: 'Код Майстра',
      lobby_dm_enter: 'Увійти як Майстер',
      lobby_online_pill: '● У кімнаті',
      lobby_waking: 'Сервер прокидається... зачекайте кілька секунд.',
      lobby_load_error: 'Не вдалося завантажити список персонажів із сервера.',
      lobby_ws_waking: 'Сервер прокидається... повторюємо підключення.',

      handout_default_title: 'Древній Напис',
      handout_scroll_default: 'Древній Свиток / Напис',
      close_btn: '✕ Закрити',
      handout_deciphered_words: 'Розшифровано слів: {pct}%',
      handout_translated_by: 'Переклав: {name}',
      handout_share_translation: 'Поділитися перекладом з групою',
      handout_delete: 'Видалити напис',

      lb_title_new: 'Конструктор мови чи шифру Ферії',
      lb_title_edit: 'Редагування мови: {name}',
      lb_name_label: 'Назва мови',
      lb_name_placeholder: 'Напр. Мова Тіньового Пророка',
      lb_origin_label: 'Походження',
      lb_origin_feria: 'Світ Ферії',
      lb_origin_standard: 'Стандартна D&D',
      lb_origin_exotic: 'Екзотична D&D',
      lb_symbol_label: 'Символ',
      lb_color_label: 'Барва',
      lb_script_label: 'Писемність у хроніці',
      lb_script_ancient: 'Давній Кірос (ΑΒΓѢѦ)',
      lb_script_elvish: "Ельфійська в'язь (αεηθλ)",
      lb_script_runic: 'Дворфійські руни (ᚠᚢᚦᚨᚱ)',
      lb_script_infernal: 'Інфернальні символи (ΨΩ†‡∆)',
      lb_script_draconic: 'Драконячі знаки (ΔΛΣᚠᚲ)',
      lb_script_druidic: 'Друїдичні знаки (ᚠᚦ❦✿)',
      lb_script_alien: 'Глибинні гліфи (⊗⊕◈⌖)',
      lb_script_imperial: 'Імперський шифр (⌸⌖⌬01A)',
      lb_script_steppe: 'Степова писемність (ҚҒҢӨ)',
      lb_script_cipher: 'Злодійський шифр (†§※◊)',
      lb_dsp_heading: 'Акустичний DSP-профіль тарабарщини',
      lb_test_voice: 'Послухати через мій мікрофон',
      lb_grain_label: 'Розмір складу',
      lb_pitch_label: 'Висота / Темп тону',
      lb_formant_label: 'Зсув формант',
      lb_sub_label: 'Демонічна суб-октава',
      lb_ring_hz_label: 'Кільцева модуляція',
      lb_ring_mix_label: 'Сила модуляції',
      lb_reverb_label: 'Відлуння / Реверб',
      lb_chorus_label: 'Хорус',
      lb_filter_type_label: 'Фільтр тембру',
      lb_filter_bandpass: 'Bandpass (Резонанс)',
      lb_filter_lowshelf: 'Low Shelf (Глибокий бас)',
      lb_filter_highshelf: 'High Shelf (Кришталь)',
      lb_filter_lowpass: 'Low Pass (Приглушено)',
      lb_filter_allpass: 'Allpass (Нейтральний)',
      lb_filter_freq_label: 'Частота фільтра',
      lb_known_chars_label: 'Хто з героїв знає цю мову',
      lb_delete_btn: 'Видалити мову',
      lb_cancel_btn: 'Скасувати',
      lb_save_btn: 'Зберегти мову',
      lb_confirm_delete: 'Видалити цю мову з кампанії?',
      lb_err_name_len: 'Назва мови має містити від 1 до 80 символів.',

      hero_fallback: 'Герой',
      role_fallback: 'Роль',
      dm_name: 'Майстер (ГМ)',
      dm_role_title: 'Володіє всіма мовами світу',
      dm_short_title: 'Game Master',
      player_fallback: 'Гравець',
      you_suffix: '(Ви)',
      mic_toggle_title: 'Увімкнути або вимкнути мікрофон',
      mic_label: 'Мікрофон',
      mic_enable: 'Увімкнути мік',
      mic_muted: 'Вимкнено',
      mic_meter_title: 'Рівень сигналу мікрофона і поріг шумодаву',
      mic_gate_title: 'Поріг шумодаву',
      mic_select_title: 'Вибір мікрофона',
      mic_default_opt: 'Стандартний мікрофон',
      mic_unavailable: 'Мікрофон недоступний (режим слухача). Натисніть «Мікрофон», щоб надати доступ або перевірте HTTPS.',
      noise_gate_title: 'Відсікає фоновий шум кімнати та клавіатури, коли ви мовчите',
      noise_gate_label: 'Шумодав',
      ai_denoise_title: 'Нейромережеве шумопоглинання (DeepFilterNet3 48 кГц / RNNoise) прибирає клавіатуру й кліки миші навіть під час розмови',
      ai_denoise_label: 'ШІ-шумодав',
      ai_denoise_opt_dfn3: 'DeepFilterNet3 (Pro)',
      ai_denoise_opt_rnnoise: 'RNNoise (Легкий)',
      ai_denoise_opt_off: 'Вимк. (Браузер)',
      ai_denoise_status_loading: 'Завантаження…',
      ai_denoise_status_dfn3: 'DFN3 48k',
      ai_denoise_status_rnnoise: 'RNNoise',
      ai_denoise_status_off: 'Вимк.',
      ai_denoise_overload_toast: 'Високе навантаження CPU — перемкнено на легкий RNNoise.',
      atmo_title: 'Ті, хто знає мову, чують розбірливий голос із легким тематичним забарвленням',
      atmo_label: 'Атмосферний тембр',
      dm_gibberish_title: 'Дозволяє Майстру тимчасово чути не-Загальні мови гравців у вигляді тарабарщини',
      dm_gibberish_label: 'Чути тарабарщину як гравці',
      dm_record_title: 'Записати чисте аудіо сесії та таймлайн мовців',
      dm_record_start: 'Запис сесії',
      dm_record_stop: 'Стоп запис',
      dm_record_reminder_text: 'Запис сесії вимкнено — не забудьте увімкнути запис для хроніки гри.',
      dm_record_reminder_start: 'Почати запис',
      dm_record_reminder_dismiss: 'Сховати',
      dm_record_saved: 'Запис сесії та таймлайн збережено ({audio})',
      dm_record_unsupported: 'Запис сесії не підтримується в цьому браузері.',
      dm_record_leave_warn: 'Триває запис сесії. Зупиніть його перед виходом, щоб зберегти файл.',
      dm_record_recovery_found: 'Знайдено незавершений запис сесії ({started}, {mb} МБ).',
      dm_record_recover_btn: 'Відновити й завантажити',
      dm_record_discard_btn: 'Видалити',
      dm_record_recovered: 'Відновлений запис збережено ({audio})',
      dm_record_pause_title: 'Призупинити або продовжити запис (Alt+P)',
      dm_record_pause: 'Пауза',
      dm_record_resume: 'Продовжити',
      dm_record_saved_badge_title: 'Автозбережено у браузері (IndexedDB)',
      dm_record_folder_btn: 'Папка запису',
      dm_record_folder_title: 'Обрати папку для прямого збереження записів',
      dm_record_folder_set: 'Записи зберігатимуться напряму в: {name}',
      dm_record_folder_saved: 'Збережено напряму в {dir}: {audio}',
      dm_record_folder_fallback: 'Не вдалося записати в папку — завантажено через браузер',
      dm_marker_combat_title: 'Позначити бій (Alt+1)',
      dm_marker_combat: 'Бій',
      dm_marker_loot_title: 'Позначити лут (Alt+2)',
      dm_marker_loot: 'Лут',
      dm_marker_quest_title: 'Позначити квест (Alt+3)',
      dm_marker_quest: 'Квест',
      dm_marker_important_title: 'Позначити важливе (Alt+4)',
      dm_marker_important: 'Важливе',
      dm_marker_note_placeholder: 'Коротка примітка (Enter або тег)...',
      dm_marker_add_btn: '+ Маркер',
      dm_marker_pinned: 'Маркер додано: {cat} ({time})',
      self_monitor_title: 'Почути свій власний голос у навушниках',
      self_monitor_btn: 'Тест голосу',
      self_monitor_mode_title: 'Режим самопрослуховування',
      self_monitor_gibberish: 'Чути як Тарабарщину',
      self_monitor_atmo: 'Чути як Розуміючий',
      leave_title: 'Повернутися до вибору персонажа',
      leave_btn: 'Вийти',

      active_lang_prefix: 'Зараз звучить мова:',
      return_common: 'Повернутися на Загальну',
      reply_prompt_default: 'До вас звертаються мовою!',
      reply_prompt_msg: '<strong>{name}</strong> говорить мовою <strong>{icon} {lang}</strong>',
      reply_prompt_accept: 'Перемкнутися і відповісти цією мовою',

      whisper_active_prefix: 'Телепатичний шепіт для:',
      whisper_active_suffix: 'інші не чують вас',
      whisper_stop: 'Завершити шепіт',
      whisper_target_fallback: 'Співрозмовник',
      whisper_chat_placeholder: 'Телепатичний шепіт для {name}...',
      whisper_muted_status: 'Таємний шепіт (не вам)',
      whisper_to_me_suffix: ' (Шепіт вам)',

      altar_status_foreign: 'Непосвячені чують лише тарабарщину та бачать рунічний шифр',
      altar_status_common: 'Голос звучить вільно — вас розуміють усі присутні',
      altar_reset: 'На Загальну',
      available_langs: 'Доступні мови',
      cat_standard: 'Стандартні мови',
      cat_exotic: 'Екзотичні та таємні',
      cat_feria: 'Мови та шифри Ферії',
      lang_edit_title: 'Налаштувати звук і руни',
      understand_some: 'Розуміють ({lang}): {names}',
      understand_none: 'Розуміють ({lang}): ніхто з гравців!',

      voice_hall: 'Голосова зала',
      session_connecting: 'Підключення...',
      session_reconnecting: 'Відновлення з’єднання...',
      session_reconnecting_attempt: 'Відновлення з’єднання... (спроба {n})',
      session_syncing: 'Синхронізація...',
      session_online: 'З’єднано',
      session_offline_left: 'Ви вийшли',
      session_offline_lost: 'З’єднання втрачено',
      session_lost_toast: 'Не вдалося відновити з’єднання. Оновіть сторінку.',
      voice_hall_hint: 'Невідомі мови спотворюються наживо та приховують свою назву',

      conn_connected: 'Прямий зв’язок',
      conn_relay: 'Ретранслятор',
      conn_reconnecting: 'Перепідключення...',
      conn_failed: 'Немає зв’язку',
      conn_connecting: 'З’єднання...',
      peer_whisper_btn: 'Шепіт',
      peer_whisper_title: 'Телепатичний шепіт лише цьому гравцю',
      peer_reconnect_title: 'Перепідключити звук',
      peer_reconnect_toast: 'Перепідключення аудіо-з’єднання...',
      peer_mute_btn: 'Тихо',
      peer_sound_btn: 'Звук',
      peer_sound_title: 'Вимкнути або увімкнути звук учасника',
      peer_unknown_lang: '? Невідома мова',

      dm_backup_default: 'Знайдено локальну резервну копію кампанії в браузері.',
      dm_backup_found: 'У браузері є резервна копія кампанії (повідомлень: {msgs}, мов: {langs}, героїв: {chars}). Відновити її на сервері?',
      dm_restore_btn: 'Відновити з бекапу',
      dm_panel_title: 'Панель Майстра',
      dm_export_btn: 'Експорт JSON',
      dm_export_title: 'Зберегти мови, героїв та хроніку у JSON-файл',
      dm_import_btn: 'Імпорт JSON',
      dm_import_title: 'Відновити стан кампанії з JSON-файлу',
      dm_reset_dialogues: 'Скинути всі діалоги',
      dm_new_lang_btn: '+ Нова мова / шифр',
      dm_dialogue_active: 'Діалог: {lang}',
      dm_dialogue_start: 'Діалог ({lang})',
      dm_delete_char_btn: 'Видалити',
      dm_delete_char_title: 'Видалити персонажа',
      dm_confirm_delete_char: 'Видалити персонажа «{name}»?',
      dm_new_char_name: "Ім'я нового героя",
      dm_new_char_title: 'Титул або клас',
      dm_add_char_btn: '+ Додати героя',
      dm_default_char_title: 'Авантюрист',

      chat_title: 'Хроніка та Рунічні Написи',
      chat_clear_title: 'Очистити всю хроніку повідомлень',
      chat_clear_btn: 'Очистити хроніку',
      chat_confirm_clear: 'Очистити всю хроніку повідомлень?',
      chat_empty: "Записи з'являться тут. Текст шифрується на сервері залежно від обраної мови мовця.",
      chat_send_handout: 'Надіслати як Древній Свиток або напис',
      chat_handout_placeholder: 'Заголовок напису (напр. Обеліск у трюмі)',
      chat_input_placeholder: 'Записати фразу обраною мовою або текст напису...',
      chat_send_btn: 'Записати',
      chat_open_scroll: 'Відкрити Свиток',
      chat_translate_party: 'Перекласти групі',
      chat_all_players: 'Усі гравці',
      chat_all_short: 'Усі',
      chat_reveal_title: 'Розшифрувати на {pct}%',
      chat_delete_btn: 'Видалити',
      chat_delete_title: 'Видалити повідомлення з хроніки для всіх',
      chat_badge_telepathy: 'Телепатія',
      chat_badge_deciphered: 'Розшифровано на {pct}%',
      chat_badge_translated: 'Переклав: {name}',

      toast_no_ws: 'Немає зв’язку з сервером — спробуйте за секунду.',
      toast_import_success: 'Кампанію та хроніку відновлено з резервної копії.',
      toast_import_bad_json: 'Не вдалося прочитати JSON-файл резервної копії.',
      toast_dialogue_on: 'Майстер увімкнув Режим Діалогу: ви зараз говорите мовою «{lang}».',
      toast_dialogue_off: 'Режим Діалогу завершено — ви повернулися на Загальну мову.',
      toast_lang_created: 'Мову «{name}» створено та збережено{note}.',
      toast_lang_updated: 'Мову «{name}» оновлено та збережено{note}.',
      toast_lang_deleted: 'Мову «{name}» видалено{note}.',
      toast_local_cache_note: ' (локальний кеш)'
    }
  };

  function detectInitialLang() {
    try {
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(LS_KEY) : null;
      if (saved === 'uk' || saved === 'en') return saved;
    } catch {}
    return 'en';
  }

  let currentLang = detectInitialLang();

  function getLang() {
    return currentLang;
  }

  function setLang(lang) {
    currentLang = lang === 'uk' ? 'uk' : 'en';
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(LS_KEY, currentLang);
    } catch {}
    return currentLang;
  }

  function t(key, vars) {
    const dict = DICTS[currentLang] || DICTS.en;
    let str = Object.prototype.hasOwnProperty.call(dict, key)
      ? dict[key]
      : (DICTS.en[key] || key);
    if (vars && typeof vars === 'object') {
      for (const [k, v] of Object.entries(vars)) {
        str = str.replaceAll(`{${k}}`, String(v ?? ''));
      }
    }
    return str;
  }

  function langName(langOrId, fallbackName) {
    const id = typeof langOrId === 'string' ? langOrId : langOrId?.id;
    const rawName = typeof langOrId === 'object' && langOrId ? langOrId.name : fallbackName;
    if (id) {
      if (currentLang === 'uk' && Object.prototype.hasOwnProperty.call(BUILTIN_LANG_UK, id)) {
        return BUILTIN_LANG_UK[id];
      }
      if (currentLang === 'en' && Object.prototype.hasOwnProperty.call(BUILTIN_LANG_EN, id)) {
        return BUILTIN_LANG_EN[id];
      }
    }
    return rawName || (id && BUILTIN_LANG_EN[id]) || '';
  }

  function applyDom(root = typeof document !== 'undefined' ? document : null) {
    if (!root) return;
    if (root.documentElement) {
      root.documentElement.lang = currentLang;
    }
    if (typeof root.title === 'string') {
      root.title = t('page_title');
    }
    root.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (key) el.textContent = t(key);
    });
    root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const key = el.getAttribute('data-i18n-placeholder');
      if (key) el.setAttribute('placeholder', t(key));
    });
    root.querySelectorAll('[data-i18n-title]').forEach((el) => {
      const key = el.getAttribute('data-i18n-title');
      if (key) el.setAttribute('title', t(key));
    });
    root.querySelectorAll('.ui-lang-btn').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.uiLang === currentLang));
    });
  }

  return {
    LS_KEY,
    BUILTIN_LANG_EN,
    BUILTIN_LANG_UK,
    DICTS,
    getLang,
    setLang,
    t,
    langName,
    applyDom
  };
});
