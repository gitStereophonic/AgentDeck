#pragma once

#include "voice_sync.h"

namespace Outbox {
namespace Store = VoiceStore;
namespace C = Control;
enum Page { Closed, List, Pick, Remove, Recording, Editor };
enum Task { None, Load, Record, Sync, Transcript, SaveEdit, Assign, Arm, Clear, Sent };
Page page = Closed;
Task task = None;
int cursor, work, nextSync, pickAgent;
uint32_t generation, retry[Store::capacity], nextAttempt;
bool ready, failed, committed, wasLinked;
bool manual[Store::capacity];
Row choice;
String message;
int started;

bool hidden(const Store::Entry& e) {
  return e.agent == Alerts::Codex && CodexVisibility::saved.find(e.key) >= 0;
}

int count() {
  int total = 0;

  if (ready) {
    for (const auto& e : Store::entries) {
      total += e.status != Store::Empty && e.status != Store::Foreign && !hidden(e);
    }
  }

  return total;
}

void selectSaved() {
  for (int i = 0; i < Store::capacity; i++) {
    const int slot = (cursor + i) % Store::capacity;
    const auto& e = Store::entries[slot];

    if (e.status != Store::Empty && e.status != Store::Foreign && !hidden(e)) {
      cursor = slot;
      break;
    }
  }
}

void address(Store::Entry& e, int agent, const Row& row) {
  e.agent = agent;
  memcpy(e.key, row.key, sizeof(e.key));
  memcpy(e.project, row.project, sizeof(e.project));
  memcpy(e.title, row.title, sizeof(e.title));
}

bool start(Task action, int slot, const Store::Entry& e) {
  if (action != Load && generation != NoticeLog::mountId.load()) {
    message = "Card reconnected   Review again";

    return false;
  }

  const auto op = action == Load ? Store::Scan : action == Record ? Store::Start :
    action == Sync ? Store::Upload : Store::Change;

  if (!Store::submit(op, slot, e)) {
    message = "Card or memory unavailable";

    return false;
  }

  task = action;
  work = slot;

  return true;
}

void change(Task action) {
  auto e = Store::entries[cursor];

  if (action == Clear || action == Sent) {
    e.status = Store::Empty;
  } else if (action == Assign) {
    address(e, pickAgent, choice);
  } else {
    e.status = action == Arm ? Store::Locked : Store::Draft;
    strcpy(e.text, C::body.c_str());
  }

  if (!start(action, cursor, e) && (action == Arm || action == SaveEdit)) {
    C::result("Not saved - not sent");
  }
}

void open(bool record) {
  NoticeLog::checkCard.store(true);
  page = List;
  started = tick;
  message = "";

  if (!record) {
    if (ready) {
      selectSaved();
    }

    return;
  }

  if (!ready || task != None) {
    message = "Wait for card, then V";

    return;
  }

  for (int i = 0; i < Store::capacity; i++) {
    if (Store::entries[i].status != Store::Empty) {
      continue;
    }

    Store::Entry e = {};
    e.agent = 2;
    const Agent& agent = agents[selected];

    if (agent.count) {
      address(e, selected, agent.rows[agent.index]);
    }

    const uint32_t epoch = NoticeLog::epoch.load();
    e.created = epoch ? epoch + NoticeLog::uptime() : 0;

    if (start(Record, i, e)) {
      page = Recording;
      cursor = i;
      retry[i] = 0;
      manual[i] = false;
    }

    return;
  }

  message = "Queue full   X discard a slot";
}

void leaveEditor() {
  C::closeLink();
  C::page = C::Closed;
  C::replyAgent = -1;
  C::fromQueue = C::queueCommit = committed = false;
  C::body = "";
  page = List;
}

void review() {
  const auto& e = Store::entries[cursor];
  const Row* row = e.agent < 2 ? C::liveRow(e.agent, e.key) : nullptr;

  if (!row || hidden(e)) {
    message = linked ? "L choose a live session" : "Connect to Mac to review";

    return;
  }

  C::begin(C::Edit, *row, e.agent);
  C::fromQueue = true;
  C::body = e.text;
  C::offset = C::pageBefore(C::body.length());
  page = Editor;
  committed = false;
}

void complete(Task done, bool ok) {
  task = None;

  if (done == Sync && ok && VoiceSync::transfer.text[0]) {
    auto draft = Store::entries[work];
    draft.status = Store::Draft;
    strcpy(draft.text, VoiceSync::transfer.text);
    memset(VoiceSync::transfer.text, 0, sizeof(VoiceSync::transfer.text));

    if (start(Transcript, work, draft)) {
      return;
    }

    ok = false;
  }

  if (done == Sync) {
    manual[work] = VoiceSync::transfer.rejected;
    retry[work] = millis() + 60000;
    message = manual[work] ? "No usable text   Enter retry" : "Voice kept   Enter retry";

    return;
  }

  if (!ok) {
    ready = false;
    failed = true;
    generation = Store::mount;
    message = "Card error   R retry";

    if (page == Editor && done != Sent) {
      leaveEditor();
    }

    if (page == Recording) {
      C::closeLink();
      C::page = C::Closed;
      page = List;
    }

    return;
  }

  if (done == Load) {
    ready = true;
    generation = Store::mount;
    message = "";
    memset(retry, 0, sizeof(retry));
    memset(manual, 0, sizeof(manual));
    selectSaved();
  } else if (done == Record) {
    if (Store::entries[work].status == Store::Audio) {
      message = "Saved   Will transcribe on Mac";
    } else if (!message.length()) {
      message = "Too short   Not saved";
    }

    C::page = C::Closed;
    page = List;
  } else if (done == Transcript) {
    retry[work] = 0;
    message = Store::entries[work].agent == 2 ? "Draft ready   L choose target" : "Draft ready   Enter review";
  } else if (done == Arm) {
    committed = true;

    if (!C::sameTarget() || int32_t(millis() - C::deadline) >= 0) {
      C::result("Not sent - chat changed");
    } else {
      C::submit();
    }
  } else if (done == Assign) {
    message = "Target saved   Enter review";
  } else if (done == Clear || done == Sent) {
    selectSaved();
    message = done == Clear ? "Slot cleared" : "Sent";
  }
}

void editor() {
  C::update();

  if (C::queueCommit) {
    C::queueCommit = false;

    if ((C::page == C::Confirm || C::page == C::RelayConfirm) && C::sameTarget() &&
        int32_t(millis() - C::deadline) < 0) {
      change(Arm);
    } else {
      C::result("Review again - not sent");
    }
  } else if (committed && C::page == C::Result) {
    C::body = "";

    if (C::notice == "delivered" || C::notice == "queued" || C::slashDone()) {
      change(Sent);
    } else {
      message = "Locked   Check chat before clearing";
    }

    committed = false;
  }
}

void schedule() {
  const uint32_t now = millis();

  if (!linked || int32_t(now - nextAttempt) < 0 || ESP.getFreeHeap() < (Remote::active ? 85000 : 40000)) {
    return;
  }

  nextAttempt = now + 2000;

  for (int n = 0; n < Store::capacity; n++) {
    const int i = nextSync;
    nextSync = (nextSync + 1) % Store::capacity;
    const auto& e = Store::entries[i];

    if (e.status != Store::Audio || hidden(e) || manual[i] || (retry[i] && int32_t(now - retry[i]) < 0)) {
      continue;
    }

    if (start(Sync, i, e)) {
      VoiceSync::transfer.start(e.blocks);
    }

    return;
  }
}

void update(bool available) {
  if (task == Record && Store::job.load() == Store::Capture && Store::stop.load() == Store::Continue) {
    if (C::page == C::Closed) {
      C::record(true);
    }

    if (C::page == C::Recording) {
      C::streamAudio();
    }

    if (C::page == C::Result) {
      message = C::notice;
    }
  }

  if (task != None) {
    if (Store::job.load() == Store::Done && !VoiceSync::transfer.busy.load()) {
      complete(task, Store::collect());
    }

    return;
  }

  if (page == Editor) {
    editor();

    return;
  }

  if (NoticeLog::state.load() != NoticeLog::Ready || generation != NoticeLog::mountId.load()) {
    ready = false;

    if (generation != NoticeLog::mountId.load()) {
      failed = false;
    }

    if (page != Closed) {
      page = List;
    }
  }

  if (!ready) {
    if (!failed && NoticeLog::state.load() == NoticeLog::Ready) {
      start(Load, 0, {});
    }

    return;
  }

  if (linked != wasLinked) {
    wasLinked = linked;
    memset(retry, 0, sizeof(retry));
    nextAttempt = 0;
  }

  if (available && (page == Closed || page == List)) {
    schedule();
  }
}

void pick(int agent, int delta) {
  const auto& list = agents[agent];
  int pos = list.index;

  for (int i = 0; i < list.count; i++) {
    if (delta && !memcmp(choice.key, list.rows[i].key, 8)) {
      pos = (i + delta + list.count) % list.count;
    }
  }

  choice = list.count ? list.rows[pos] : Row{};
  pickAgent = agent;
  started = tick;
}

void key(Keyboard_Class& keys, const Keyboard_Class::KeysState& state) {
  const char c = state.word.empty() ? 0 : state.word.back();
  const bool back = keys.isKeyPressed('`') || state.del;
  const int step = c == ';' ? -1 : c == '.' ? 1 : 0;

  if (page == Editor) {
    if (task != None || committed) {
      return;
    }

    const auto before = C::page;
    C::key(keys, state);

    if (C::page == C::Closed) {
      leaveEditor();
    } else if (before == C::Edit && C::page == C::Review &&
               strcmp(C::body.c_str(), Store::entries[cursor].text)) {
      change(SaveEdit);
    }

    return;
  }

  if (keys.isPressed() != 1) {
    return;
  }

  if (page == Recording) {
    if (back && Store::stop.load() == Store::Continue) {
      C::closeLink();
      C::page = C::Closed;
      Store::stop.store(Store::Abort);
      message = "Discarded";
    } else if (C::page == C::Recording && (state.enter || c == 'v')) {
      C::stopRecording();
    }

    return;
  }

  if (back) {
    page = page == List ? Closed : List;
    message = "";

    return;
  }

  if (c == 'r' && !ready) {
    failed = false;
    NoticeLog::retryMount();

    return;
  }

  if (!ready || task != None) {
    return;
  }

  message = "";
  const auto& e = Store::entries[cursor];

  if (page == Remove) {
    if (c == 'y') {
      change(Clear);
      page = List;
    }

    return;
  }

  if (page == Pick) {
    if (c == ',' || c == '/') {
      pick(1 - pickAgent, 0);
    } else if (step) {
      pick(pickAgent, step);
    } else if (state.enter && C::liveRow(pickAgent, choice.key)) {
      change(Assign);
      page = List;
    }

    return;
  }

  if (step) {
    cursor = (cursor + step + Store::capacity) % Store::capacity;
    started = tick;
  } else if (c == 'v') {
    open(true);
  } else if (c == 'x' && e.status != Store::Empty && e.status != Store::Foreign) {
    page = Remove;
  } else if (hidden(e)) {
    message = "Restore hidden chat first";
  } else if (c == 'l' && linked && e.status == Store::Draft) {
    page = Pick;
    pick(e.agent < 2 ? e.agent : selected, 0);
  } else if (state.enter && e.status == Store::Draft) {
    review();
  } else if (state.enter && e.status == Store::Audio) {
    manual[cursor] = false;
    retry[cursor] = nextAttempt = 0;
    nextSync = cursor;
    message = linked ? "Waiting for Mac" : "Will sync when connected";
  }
}

void draw() {
  constexpr uint16_t muted = 0xb59c;

  if (page == Editor) {
    C::draw();

    if (task == Arm || task == SaveEdit || task == Sent) {
      box(0, 116, 240, 19, 0x2148);
      text("Saving to microSD...", 120, 121, TFT_YELLOW);
    }

    return;
  }

  box(0, 16, 240, 16, 0x2148);
  box(0, 115, 240, 20, 0x2148);
  text("VOICE SD", 32, 20, TFT_WHITE);

  if (!ready) {
    text(task == Load ? "Reading queue..." : "Check microSD", 120, 62, TFT_YELLOW);
    text("R retry   Esc back", 120, 121, muted);

    return;
  }

  if (page == Recording) {
    if (C::page == C::Recording) {
      C::drawRecording();
      text("V stop   Esc discard", 120, 121, muted);
    } else {
      text(Store::stop.load() == Store::Continue ? "Preparing..." : "Closing recording...", 120, 62, muted);
    }

    return;
  }

  const auto& e = Store::entries[cursor];
  const bool picking = page == Pick;
  const bool removing = page == Remove;
  const int agent = picking ? pickAgent : e.agent;
  const bool masked = !picking && hidden(e);
  const char* states[] = {"Free", "Incomplete", "Audio", "Draft", "Locked", "Unreadable"};
  const bool busy = task == Sync || task == Transcript;
  text(String(cursor + 1) + "/" + Store::capacity, 98, 20, muted);
  text(picking ? "Pick target" : removing ? "Discard?" : busy ? "Transcribing" :
    masked ? "Hidden" : states[e.status], 185, 20, TFT_YELLOW);
  String hint = "V record   Up/Down   Esc back";

  if (picking || (!masked && e.status >= Store::Audio && e.status <= Store::Locked)) {
    text(agent < 2 ? names[agent] : "Unassigned", 43, 42, agent < 2 ? colors[agent] : muted);
    caption(picking ? choice.project : e.project, 160, 42, 17, 0, TFT_WHITE);
    caption(picking ? choice.title : e.title, 120, 58, 37, tick - started, TFT_WHITE);

    if (picking) {
      text(C::liveRow(agent, choice.key) ? "Enter select" : "No live session", 120, 85, TFT_YELLOW);
      hint = "< > agent  Up/Down chat  Esc";
    } else {
      if (e.status == Store::Locked) {
        text("Check chat before clearing", 120, 80, TFT_YELLOW);
      } else if (e.status == Store::Draft) {
        caption(e.text, 120, 78, 37, 0, muted);
        hint = "Enter edit  L target  X clear  V rec";
      } else {
        const int tenths = e.blocks * C::blockMs / 100;
        text(manual[cursor] ? String("Manual retry") : String(tenths / 10) + "." + tenths % 10 + " sec", 120, 78, muted);
        hint = "Enter sync   X clear   V rec   Esc";
      }
    }
  } else if (!masked) {
    text(e.status == Store::Empty ? "V to record a request" : e.status == Store::Partial ?
      "Recording interrupted" : "Check file on card", 120, 62, muted);
  }

  if (e.status == Store::Locked || e.status == Store::Partial || masked) {
    hint = "X clear   Up/Down   Esc back";
  }

  if (removing) {
    hint = "Y discard permanently   Esc cancel";
  } else if (busy) {
    hint = String("Sync slot ") + (work + 1) + "   Esc back";
  } else if (message.length() && page == List) {
    text(message, 120, 99, TFT_YELLOW);
  }

  text(hint, 120, 121, removing ? TFT_YELLOW : muted);
}
}
