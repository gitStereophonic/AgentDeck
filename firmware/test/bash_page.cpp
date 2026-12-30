#include <cassert>
#include "../src/bash_page.h"

using namespace Reviews;

int main() {
  uint8_t frame[29 + BashPart::capacity] = {};
  uint8_t request[19] = {35};
  BashPart part;
  frame[3] = 0x88;
  frame[4] = request[1] = 71;
  frame[20] = 80;
  frame[23] = 3;
  frame[25] = 1;
  frame[27] = 25;
  memcpy(frame + 29, "\ncommand \"", 10);
  assert(!part.accept(frame, sizeof(frame) - 1, request, false));
  assert(part.accept(frame, sizeof(frame), request, false));
  assert(part.index == 0 && part.count == 3 && part.first == 1 && part.end == 25);
  frame[21] = request[17] = 2;
  frame[25] = 0;
  assert(!part.accept(frame, 29, request, true));
  assert(!part.accept(frame, 50, request, true));
  assert(part.accept(frame, 54, request, true));
  assert(part.index == 2 && part.first == 0 && part.end == 25);
  frame[4]++;
  assert(!part.accept(frame, 54, request, true));
  frame[4]--;
  frame[23]++;
  assert(!part.accept(frame, 54, request, true));
  frame[23]--;
  frame[21] = 1;
  assert(!part.accept(frame, sizeof(frame), request, true));
  request[17] = 1;
  assert(part.accept(frame, sizeof(frame), request, true));
  frame[20] = 0;
  assert(!part.accept(frame, sizeof(frame), request, true));
}
