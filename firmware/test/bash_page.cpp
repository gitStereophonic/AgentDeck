#include <cassert>
#include "../src/bash_page.h"

using namespace Reviews;

int main() {
  uint8_t frame[29 + PreviewPart::capacity] = {};
  uint8_t request[19] = {35};
  PreviewPart part;
  frame[3] = 0x88;
  frame[4] = request[1] = 71;
  frame[20] = 80;
  frame[23] = 3;
  frame[25] = 1;
  frame[27] = 25;
  memcpy(frame + 29, "\ncommand \"", 10);
  assert(!part.accept(frame, sizeof(frame) - 1, request, false, bashAction));
  assert(part.accept(frame, sizeof(frame), request, false, bashAction));
  assert(part.index == 0 && part.count == 3 && part.first == 1 && part.end == 25);
  frame[21] = request[17] = 2;
  frame[25] = 0;
  assert(!part.accept(frame, 29, request, true, bashAction));
  assert(!part.accept(frame, 50, request, true, bashAction));
  assert(part.accept(frame, 54, request, true, bashAction));
  assert(part.index == 2 && part.first == 0 && part.end == 25);
  frame[4]++;
  assert(!part.accept(frame, 54, request, true, bashAction));
  frame[4]--;
  frame[23]++;
  assert(!part.accept(frame, 54, request, true, bashAction));
  frame[23]--;
  frame[21] = 1;
  assert(!part.accept(frame, sizeof(frame), request, true, bashAction));
  request[17] = 1;
  assert(part.accept(frame, sizeof(frame), request, true, bashAction));
  frame[20] = 0;
  assert(!part.accept(frame, sizeof(frame), request, true, bashAction));

  PreviewPart tool;
  frame[20] = 60;
  frame[21] = 0;
  frame[23] = 2;
  frame[25] = 1;
  frame[27] = 12;
  assert(!tool.accept(frame, sizeof(frame), request, false, toolAction));
  frame[3] = 0x8c;
  assert(!tool.accept(frame, sizeof(frame), request, false, toolAction));
  memcpy(frame + 29, "\ntool \"Read\"\n", 13);
  assert(!tool.accept(frame, sizeof(frame), request, false, bashAction));
  assert(tool.accept(frame, sizeof(frame), request, false, toolAction));
  assert(!tool.seen(0, 2));
  assert(!tool.seen(0, 2));
  frame[21] = request[17] = 1;
  assert(!tool.accept(frame, 60, request, true, toolAction));
  frame[25] = frame[27] = 0;
  frame[3] = 0x88;
  assert(!tool.accept(frame, 60, request, true, bashAction));
  frame[3] = 0x8c;
  frame[4]++;
  assert(!tool.accept(frame, 60, request, true, toolAction));
  frame[4]--;
  assert(tool.accept(frame, 60, request, true, toolAction));
  assert(!tool.seen(0, 1));
  frame[21] = request[17] = 0;
  frame[25] = 1;
  frame[27] = 12;
  assert(tool.accept(frame, sizeof(frame), request, true, toolAction));
  assert(!tool.seen(1, 2));
  frame[21] = request[17] = 1;
  frame[25] = frame[27] = 0;
  assert(tool.accept(frame, 60, request, true, toolAction));
  assert(tool.seen(0, 1));
  assert(tool.seen(0, 1));
}
