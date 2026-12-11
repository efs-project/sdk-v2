// SPDX-License-Identifier: MIT
// DEV ONLY: a SECOND derivation of the fold data, from ICU 79.1 (Unicode 18.0.0). The contracts' generator (one
// generator, reading the pinned UCD 18.0.0 files with their sha-256) owns the real file, which rides the vendored
// bundle; this one exists so the SDK's fold engine can be tested on full data before that file lands, and so the two
// derivations can be compared once it does. Never shipped, never read by src/.
//
// Prints one table row per line, tab-separated, hex scalars (fold-data.mjs turns it into the agreed JSON shape):
//   U   <major.minor.update>                    the Unicode version ICU reports (must be 18.0.0)
//   CF  <cp> [<hex> ...]                       NFKC_Casefold of the single code point, where it is not the code point
//                                              itself (an empty list: removed). Surrogates are skipped.
//   DC  <cp> <hex> ...                         full canonical decomposition (NFD of the code point), Hangul excluded
//   CC  <cp> <class>                           canonical combining class, where it is not 0
//   CP  <first> <second> <composite>           primary composites: a two-scalar canonical mapping that is not
//                                              Full_Composition_Exclusion (Hangul excluded: algorithmic)
//   WS  <cp>                                   White_Space
//   UN  <cp>                                   unassigned (gc Cn, noncharacters included)
//   GC  <cp> <Cc|Co>                           controls and private use, for the `never` groups (surrogates are fixed)
// Build and run (macOS, Homebrew icu4c@79):
//   c++ -std=c++17 -O2 -I/opt/homebrew/opt/icu4c@79/include fold-data.cpp \
//     -L/opt/homebrew/opt/icu4c@79/lib -licuuc -licudata -o fold-data
//   ./fold-data > fold-data.tsv
#include <unicode/normalizer2.h>
#include <unicode/uchar.h>
#include <unicode/unistr.h>
#include <unicode/uversion.h>
#include <cstdio>
using namespace icu;

static void hexseq(const UnicodeString& s) {
  for (int32_t i = 0; i < s.length();) {
    UChar32 c = s.char32At(i);
    printf(" %04X", (unsigned)c);
    i += U16_LENGTH(c);
  }
}
static bool hangulSyllable(UChar32 c) { return c >= 0xAC00 && c <= 0xD7A3; }

int main() {
  UErrorCode e = U_ZERO_ERROR;
  const Normalizer2* cf = Normalizer2::getNFKCCasefoldInstance(e);
  const Normalizer2* nfc = Normalizer2::getNFCInstance(e);
  const Normalizer2* nfd = Normalizer2::getNFDInstance(e);
  if (U_FAILURE(e)) { fprintf(stderr, "icu: %s\n", u_errorName(e)); return 1; }
  UVersionInfo uv;
  u_getUnicodeVersion(uv);
  printf("U\t%d.%d.%d\n", uv[0], uv[1], uv[2]);
  long recomposeMismatch = 0;
  for (UChar32 c = 0; c <= 0x10FFFF; c++) {
    if (U_IS_SURROGATE(c)) continue;
    UnicodeString s(c);
    UnicodeString a = cf->normalize(s, e);
    if (U_FAILURE(e)) { fprintf(stderr, "fail at %X\n", (unsigned)c); return 1; }
    if (a != s) { printf("CF\t%04X", (unsigned)c); hexseq(a); printf("\n"); }
    if (!hangulSyllable(c)) {
      UnicodeString d = nfd->normalize(s, e);
      if (d != s) { printf("DC\t%04X", (unsigned)c); hexseq(d); printf("\n"); }
      UnicodeString raw;
      if (nfc->getRawDecomposition(c, raw) && raw.countChar32() == 2 &&
          !u_hasBinaryProperty(c, UCHAR_FULL_COMPOSITION_EXCLUSION)) {
        UChar32 first = raw.char32At(0), second = raw.char32At(U16_LENGTH(first));
        if (nfc->composePair(first, second) != c) recomposeMismatch++;
        printf("CP\t%04X\t%04X\t%04X\n", (unsigned)first, (unsigned)second, (unsigned)c);
      }
    }
    uint8_t k = u_getCombiningClass(c);
    if (k != 0) printf("CC\t%04X\t%u\n", (unsigned)c, k);
    if (u_hasBinaryProperty(c, UCHAR_WHITE_SPACE)) printf("WS\t%04X\n", (unsigned)c);
    int8_t gc = u_charType(c);
    if (gc == U_UNASSIGNED) printf("UN\t%04X\n", (unsigned)c);
    if (gc == U_CONTROL_CHAR) printf("GC\t%04X\tCc\n", (unsigned)c);
    if (gc == U_PRIVATE_USE_CHAR) printf("GC\t%04X\tCo\n", (unsigned)c);
  }
  if (recomposeMismatch) { fprintf(stderr, "composePair disagrees on %ld pairs\n", recomposeMismatch); return 1; }
  return 0;
}
