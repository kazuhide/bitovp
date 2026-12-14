/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kazuhide Yamamoto
 *
 * Standalone checks and CPU timing for the exact estimator in the FFmpeg
 * patch. Compile with the patched libavfilter directory on the include path.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "activeareadetect.h"

/* Generate an asymmetric picture with bright alternating texture, dark
 * margins and one hot line. Leave any row padding at a hostile high value. */
static void fill(uint8_t *base, ptrdiff_t stride, int width, int height,
                 int depth, int be, ActivePictureBounds picture)
{
    unsigned black = (1u << depth) / 16;
    unsigned white = black * 14;
    for (int y = 0; y < height; ++y) {
        uint8_t *row = base + y * stride;
        for (int x = 0; x < width; ++x) {
            int inside = x >= picture.x && x < picture.x + picture.w &&
                         y >= picture.y && y < picture.y + picture.h;
            unsigned level = (inside && (x + y) % 2) || y == 0 ? white : black;
            if (depth == 8)
                row[x] = (uint8_t)level;
            else {
                row[x * 2 + be] = (uint8_t)level;
                row[x * 2 + !be] = (uint8_t)(level >> 8);
            }
        }
    }
}

static int run(int w, int h, int depth, int be, int flip, ActivePictureBounds input, int repeats)
{
    const int row_bytes = w * (depth == 8 ? 1 : 2) + 7;
    const size_t size = (size_t)row_bytes * h;
    const size_t counter_bytes = (size_t)(w + h) * sizeof(int);
    uint8_t *buffer = malloc(size);
    int *counts = malloc(counter_bytes);
    if (!buffer || !counts) {
        free(buffer);
        free(counts);
        return 1;
    }

    memset(buffer, 255, size);
    uint8_t *first = buffer + (flip ? (h - 1) * row_bytes : 0);
    ptrdiff_t stride = flip ? -row_bytes : row_bytes;
    fill(first, stride, w, h, depth, be, input);

    int failed = 0;
    clock_t start = 0;
    for (int i = 0; i <= repeats; ++i) {
        if (i == 1)
            start = clock(); /* Skip one warm-up. */
        memset(counts, 0, counter_bytes);
        ActivePictureBounds got;
        int found = measure_active_area(first, stride, w, h, depth, be, counts, &got);
        if (found != (input.w > 0) ||
            (found && (got.x != input.x || got.y != input.y ||
                       got.w != input.w - input.w % 2 || got.h != input.h - input.h % 2))) {
            fprintf(stderr, "unexpected bounds for %dx%d, depth %d, BE %d, flip %d\n",
                    w, h, depth, be, flip);
            failed = 1;
            break;
        }
    }
    if (!failed && repeats > 0) {
        clock_t end = clock();
        if (start == (clock_t)-1 || end == (clock_t)-1 || end < start)
            failed = 1;
        else
            printf("%dx%d %d-bit: %.3f ms CPU/sample (%d iterations), %zu counter bytes\n",
                   w, h, depth, 1000.0 * (end - start) / CLOCKS_PER_SEC / repeats,
                   repeats, counter_bytes);
    }
    free(counts);
    free(buffer);
    return failed;
}

int main(void)
{
    for (int depth = 8; depth <= 16; ++depth) {
        for (int be = 0; be <= 1; ++be) {
            for (int flip = 0; flip <= 1; ++flip) {
                if (run(37, 29, depth, be, flip, (ActivePictureBounds){ 3, 4, 25, 17 }, 0) ||
                    run(37, 29, depth, be, flip, (ActivePictureBounds){ 0, 0, 0, 0 }, 0))
                    return 1;
            }
        }
    }
    puts("72 synthetic cases passed");
    return run(1920, 1080, 8, 0, 0, (ActivePictureBounds){ 60, 100, 1760, 860 }, 64) ||
           run(3840, 2160, 10, 0, 0, (ActivePictureBounds){ 120, 200, 3520, 1720 }, 32);
}
