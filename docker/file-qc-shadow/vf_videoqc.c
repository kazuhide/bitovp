/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kazuhide Yamamoto
 *
 * bitovp File QC shadow observer. Never changes the decoded frame or
 * constrains format negotiation on the other outputs of split.
 */
#include <inttypes.h>
#include <math.h>
#include <stdarg.h>
#include <stdio.h>

#include "libavutil/internal.h"
#include "libavutil/intreadwrite.h"
#include "libavutil/opt.h"
#include "libavutil/pixdesc.h"
#include "filters.h"
#include "video.h"

enum { WINDOW = 512, LINE_SIZE = 1024, PPM = 1000000, TOL = 5 };
enum PixelClass { SUB, LEGAL, NEAR, OTHER };

typedef struct Observation {
    int64_t pts;
    uint32_t hist[64];
    uint16_t cell[32];
    int y;
} Observation;

/* Consecutive nonblack frames. A gap between two black intervals is
 * simultaneously POST of the first and PRE of the second. */
typedef struct Gap {
    Observation frames[WINDOW];
    int first, count, wrapped;
    int64_t evicted_pts;
} Gap;

typedef struct Edge {
    const char *unit, *reason;
    int n, scale, anchor, y0, yn, mono, adjacent, detached, capped;
    int64_t sx, sxx, sy, syy, sxy, ticks, duration_us;
    Observation outer;
} Edge;

typedef struct Interval {
    int64_t start, end;
    const char *close;
    uint64_t frames, sub, legal, near, entropy;
    Edge pre;
    int last_y;
} Interval;

typedef struct VideoQC {
    const AVClass *class;
    int stream, max_events;
    AVRational tb;
    int width, height, depth, big_endian, grid;
    enum AVPixelFormat format;
    enum AVColorRange range;
    enum AVColorTransferCharacteristic trc;
    uint32_t cfg;
    uint64_t pixels;
    uint16_t norm[1024];
    uint8_t flags[1024], bin[1024];

    Gap gap;
    Interval black;
    int64_t first_pts, last_pts, end_pts;
    uint64_t frames, color_changes, dropped;
    int emitted, clock_anom, done;
    const char *failure, *left_boundary;
} VideoQC;

_Static_assert(sizeof(VideoQC) <= 256 * 1024, "videoqc exceeds its fixed workspace");

#define VF AV_OPT_FLAG_VIDEO_PARAM | AV_OPT_FLAG_FILTERING_PARAM
static const AVOption videoqc_options[] = {
    { "stream", "source stream index", offsetof(VideoQC, stream),
      AV_OPT_TYPE_INT, { .i64 = 0 }, 0, INT_MAX, VF },
    { "max_events", "maximum black interval records", offsetof(VideoQC, max_events),
      AV_OPT_TYPE_INT, { .i64 = 3200 }, 1, 3200, VF },
    { NULL }
};
AVFILTER_DEFINE_CLASS(videoqc);

static void fail(VideoQC *s, const char *reason)
{
    if (!s->failure)
        s->failure = reason;
}

static void report(AVFilterContext *ctx, const char *line)
{
    /* Re-establish the instance prefix even when another filter left its
     * previous line open. One av_log call holds FFmpeg's lock throughout. */
    av_log(ctx, AV_LOG_INFO, "\n[%s @ %p] [info] %s\n", ctx->name, (void *)ctx, line);
}

static void append(char *buf, size_t *used, const char *format, ...) av_printf_format(3, 4);
static void append(char *buf, size_t *used, const char *format, ...)
{
    va_list args;
    int n;
    if (*used >= LINE_SIZE)
        return;
    va_start(args, format);
    n = vsnprintf(buf + *used, LINE_SIZE - *used, format, args);
    va_end(args);
    *used = n < 0 || n >= LINE_SIZE - *used ? LINE_SIZE : *used + n;
}

static uint64_t half_even(uint64_t num, uint64_t den)
{
    uint64_t q = num / den, r = num % den;
    return q + (r > den - r || (r == den - r && (q & 1)));
}

static int observation_milli(double x, int maximum)
{
    double scaled = x * 1000;
    int whole = (int)scaled;
    double rem = scaled - whole;
    return av_clip(whole + (rem > 0.5 || (rem == 0.5 && (whole & 1))), 0, maximum);
}

static int luma_depth(enum AVPixelFormat format)
{
    switch (format) {
    case AV_PIX_FMT_YUV420P: case AV_PIX_FMT_YUV422P: case AV_PIX_FMT_YUV444P:
    case AV_PIX_FMT_YUVJ420P: case AV_PIX_FMT_YUVJ422P: case AV_PIX_FMT_YUVJ444P:
    case AV_PIX_FMT_GRAY8:
        return 8;
    case AV_PIX_FMT_YUV420P10LE: case AV_PIX_FMT_YUV420P10BE:
    case AV_PIX_FMT_YUV422P10LE: case AV_PIX_FMT_YUV422P10BE:
    case AV_PIX_FMT_YUV444P10LE: case AV_PIX_FMT_YUV444P10BE:
    case AV_PIX_FMT_GRAY10LE: case AV_PIX_FMT_GRAY10BE:
        return 10;
    default:
        return 0;
    }
}

static void configure_color(AVFilterContext *ctx, const AVFrame *frame, int initial)
{
    VideoQC *s = ctx->priv;
    int full = frame->color_range == AVCOL_RANGE_JPEG;
    int ten = s->depth == 10;
    int minimum = full ? 0 : ten ? 64 : 16;
    int maximum = full ? (ten ? 1023 : 255) : (ten ? 940 : 235);
    int threshold;
    char buf[LINE_SIZE];
    size_t used = 0;

    s->range = frame->color_range;
    s->trc = frame->color_trc;
    if (s->range != AVCOL_RANGE_MPEG && !full && s->range != AVCOL_RANGE_UNSPECIFIED) {
        fail(s, "unsupported_color_range");
        return;
    }
    switch (s->trc) {
    case AVCOL_TRC_UNSPECIFIED:
    case AVCOL_TRC_BT709: case AVCOL_TRC_SMPTE170M:
    case AVCOL_TRC_GAMMA22: case AVCOL_TRC_GAMMA28:
    case AVCOL_TRC_SMPTE240M: case AVCOL_TRC_IEC61966_2_1: case AVCOL_TRC_BT2020_10:
        threshold = ten ? (full ? 30 : 90) : (full ? 7 : 22);
        break;
    case AVCOL_TRC_SMPTE2084:
    case AVCOL_TRC_ARIB_STD_B67:
        if (!ten) {
            fail(s, "unsupported_color_trc");
            return;
        }
        threshold = s->trc == AVCOL_TRC_SMPTE2084 ? (full ? 47 : 104) : (full ? 39 : 97);
        break;
    default:
        fail(s, "unsupported_color_trc");
        return;
    }

    for (int v = 0; v < 1 << s->depth; v++) {
        s->flags[v] = v < minimum ? SUB : v == minimum ? LEGAL : v <= threshold ? NEAR : OTHER;
        s->norm[v] = v <= minimum ? 0 : v >= maximum ? 1000 :
                     half_even((v - minimum) * 1000, maximum - minimum);
        s->bin[v] = s->norm[v] * 64 / 1001;
    }
    /* Version, depth, original range and transfer. Inferred inputs must
     * remain distinguishable from their explicit LUT equivalents. */
    s->cfg = 0x01000000u | s->depth << 16 | s->range << 8 | s->trc;
    if (initial)
        append(buf, &used, "vqc_init ver=1 stream=%d cfg=%08"PRIx32" w=%d h=%d depth=%d",
               s->stream, s->cfg, s->width, s->height, s->depth);
    else
        append(buf, &used, "vqc_color_cfg seq=%"PRIu64" at_pts=%"PRId64" cfg=%08"PRIx32,
               s->color_changes++, frame->pts, s->cfg);
    append(buf, &used, " range=%s trc=%s inferred=%d tb=%d/%d",
           s->range == AVCOL_RANGE_UNSPECIFIED ? "mpeg_inferred" : full ? "jpeg" : "mpeg",
           s->trc == AVCOL_TRC_UNSPECIFIED ? "sdr_inferred" : av_color_transfer_name(s->trc),
           s->range == AVCOL_RANGE_UNSPECIFIED || s->trc == AVCOL_TRC_UNSPECIFIED,
           s->tb.num, s->tb.den);
    if (used >= LINE_SIZE)
        fail(s, "format_overflow");
    else
        report(ctx, buf);
}

/* One pass over the entire luma plane. The cells partition odd sizes
 * exactly. For tiny inputs only the histogram and mean are available. */
static void measure(const VideoQC *s, const AVFrame *frame, Observation *out, uint64_t counts[4])
{
    int rows = s->grid ? 4 : 1, cols = s->grid ? 8 : 1;
    uint64_t total = 0;

    out->pts = frame->pts;
    for (int r = 0; r < rows; r++) {
        int top = (int64_t)r * s->height / rows;
        int bottom = (int64_t)(r + 1) * s->height / rows;
        for (int c = 0; c < cols; c++) {
            int left = (int64_t)c * s->width / cols;
            int right = (int64_t)(c + 1) * s->width / cols;
            uint64_t sum = 0;
            for (int y = top; y < bottom; y++) {
                const uint8_t *p = frame->data[0] + (ptrdiff_t)y * frame->linesize[0];
                for (int x = left; x < right; x++) {
                    unsigned v = s->depth == 8 ? p[x] :
                                 (s->big_endian ? AV_RB16(p + 2*x) : AV_RL16(p + 2*x)) & 1023;
                    counts[s->flags[v]]++;
                    out->hist[s->bin[v]]++;
                    sum += s->norm[v];
                }
            }
            total += sum;
            out->cell[r*cols+c] = half_even(sum, (uint64_t)(bottom - top) * (right - left));
        }
    }
    out->y = half_even(total, s->pixels);
}

static int grid_diff(const Observation *a, const Observation *b, int center)
{
    int delta = center ? a->y - b->y : 0;
    unsigned sum = 0;
    for (int i = 0; i < 32; i++)
        sum += abs(a->cell[i] - b->cell[i] - delta);
    return half_even(sum, 32);
}

static int shot_cut(const VideoQC *s, const Observation *a, const Observation *b)
{
    uint64_t distance = 0;
    if (!s->grid)
        return 0;
    for (int i = 0; i < 64; i++)
        distance += FFABS((int64_t)a->hist[i] - b->hist[i]);
    return half_even(distance * 1000, 2 * s->pixels) >= 300 && grid_diff(a, b, 1) >= 150;
}

static int similarity(const VideoQC *s, const Observation *a, const Observation *b)
{
    double bc = 0;
    for (int i = 0; i < 64; i++)
        bc += sqrt((a->hist[i] / (double)s->pixels) * (b->hist[i] / (double)s->pixels));
    return observation_milli(bc, 1000);
}

static int entropy(const VideoQC *s, const Observation *frame)
{
    double bits = 0;
    for (int i = 0; i < 64; i++) {
        if (frame->hist[i]) {
            double p = frame->hist[i] / (double)s->pixels;
            bits -= p * log2(p);
        }
    }
    return observation_milli(bits, 6000);
}

static void push(Gap *gap, const Observation *obs)
{
    if (gap->count == WINDOW) {
        gap->wrapped = 1;
        gap->evicted_pts = gap->frames[gap->first].pts;
        gap->first = (gap->first + 1) % WINDOW;
        gap->count--;
    }
    gap->frames[(gap->first + gap->count++) % WINDOW] = *obs;
}

static const Observation *outward(const Gap *gap, int pre, int distance)
{
    int k = pre ? gap->count - 1 - distance : distance;
    return &gap->frames[(gap->first + k) % WINDOW];
}

/* Compare raw ticks, without rounding endpoints to milliseconds. Unsigned
 * subtraction also works for negative origins and intervals crossing zero. */
static uint64_t span(int64_t a, int64_t b)
{
    return a >= b ? (uint64_t)a - (uint64_t)b : (uint64_t)b - (uint64_t)a;
}

static int at_most(const VideoQC *s, uint64_t ticks, int ms)
{
    return ticks <= (uint64_t)ms * s->tb.den / (1000ULL * s->tb.num);
}

/* The same scan runs from the black interval out in both directions.
 * After the first long inner plateau only the detached-ramp flag can
 * change. An outer plateau never contributes to the regression. */
static int select_window(VideoQC *s, int pre, Edge *edge)
{
    const Gap *gap = &s->gap;
    const Observation *near = outward(gap, pre, 0);
    const Observation *prev = near;
    int n = 1, last_rise = 0, reverse = 0, shoulder = 0;
    int ramp_start = -1, ramp_rise = -1;

    for (int d = 1; d < gap->count; d++) {
        const Observation *point = outward(gap, pre, d);
        uint64_t ticks = span(point->pts, near->pts);
        int diff = point->y - prev->y;
        if (ticks > INT64_MAX / 2) {
            fail(s, "clock_anom");
            return 0;
        }
        if (!at_most(s, ticks, 2000))
            break;
        reverse += FFMAX(0, -diff);
        if (diff < -TOL || reverse > 15 || shot_cut(s, prev, point))
            break;
        if (shoulder) {
            if (ramp_start < 0 && diff <= TOL) {
                n++;
            } else {
                const Observation *base;
                if (ramp_start < 0)
                    ramp_start = d - 1;
                base = outward(gap, pre, ramp_start);
                if (diff < 0)
                    break;
                /* Trim the outer plateau just as for an adjacent ramp. A
                 * single jump followed by a long hold has only two points. */
                if (diff > TOL)
                    ramp_rise = d;
                else if (ramp_rise >= 0 &&
                         !at_most(s, span(point->pts, outward(gap, pre, ramp_rise)->pts), 120))
                    break;
                if (ramp_rise == d && d - ramp_start >= 3 && point->y - base->y >= 120 &&
                    span(point->pts, base->pts) * s->tb.num * 1000 >= 120ULL * s->tb.den) {
                    edge->detached = 1;
                    break;
                }
            }
        } else if (diff > TOL) {
            last_rise = d;
        } else if (!last_rise) {
            n++;
            shoulder = !at_most(s, ticks, 120);
        } else if (!at_most(s, span(point->pts, outward(gap, pre, last_rise)->pts), 120)) {
            break;
        }
        prev = point;
    }
    edge->adjacent = last_rise != 0;
    return last_rise ? last_rise + 1 : n;
}

static void summarize(VideoQC *s, Edge *edge, int pre, int anchor,
                      const char *boundary, int capped)
{
    const Gap *gap = &s->gap;
    const Observation *first, *last;
    uint64_t good = 0, total = 0;
    int uniform = 1;
    int64_t step = 0;
    uint64_t rate = 100000ULL * s->tb.num;

    edge->anchor = anchor;
    edge->reason = boundary;
    edge->scale = 1;
    edge->unit = "idx";
    if (!gap->count)
        return;
    edge->reason = "none";
    edge->capped = capped;
    edge->n = select_window(s, pre, edge);
    if (!edge->n)
        return;
    edge->outer = *outward(gap, pre, edge->n - 1);
    first = outward(gap, pre, pre ? edge->n - 1 : 0);
    last = outward(gap, pre, pre ? 0 : edge->n - 1);
    edge->y0 = first->y;
    edge->yn = last->y;
    edge->ticks = last->pts - first->pts;
    /* Selection limits ticks * num to 2 * den. */
    edge->duration_us = half_even(edge->ticks * s->tb.num * 1000000, s->tb.den);
    for (int d = 1; d < edge->n; d++) {
        const Observation *a = outward(gap, pre, d - 1);
        const Observation *b = outward(gap, pre, d);
        int diff = b->y - a->y;
        int64_t delta = span(a->pts, b->pts);
        if (d == 1)
            step = delta;
        uniform &= step == delta;
        good += FFMAX(diff, 0);
        total += abs(diff);
    }
    edge->mono = total ? half_even(good * 1000, total) : 0;
    if (!uniform) {
        edge->scale = (s->tb.den + rate - 1) / rate;
        edge->unit = edge->scale == 1 ? "raw" : "ctr";
    }
    for (int i = 0; i < edge->n; i++) {
        const Observation *point = outward(gap, pre, pre ? edge->n - 1 - i : i);
        int64_t x = i, y = point->y;
        if (edge->scale > 1) {
            int64_t num = (point->pts - first->pts) - (last->pts - point->pts);
            int64_t magnitude = half_even(FFABS(num), 2 * edge->scale);
            x = num < 0 ? -magnitude : magnitude;
        } else if (!uniform) {
            x = point->pts - first->pts;
        }
        /* n <= 512, |x| <= 200000, y <= 1000. Large products for
         * comparison against R^2 are left to the worker's BigInt code. */
        edge->sx += x;
        edge->sxx += x * x;
        edge->sy += y;
        edge->syy += y * y;
        edge->sxy += x * y;
    }
}

static void append_edge(char *buf, size_t *used, const char *name, const Edge *edge)
{
    append(buf, used, " %s_u=%s %s_s=%d %s_n=%d %s_sx=%"PRId64" %s_sxx=%"PRId64
           " %s_sy=%"PRId64" %s_syy=%"PRId64" %s_sxy=%"PRId64,
           name, edge->unit, name, edge->scale, name, edge->n,
           name, edge->sx, name, edge->sxx, name, edge->sy, name, edge->syy, name, edge->sxy);
    if (edge->n)
        append(buf, used, " %s_y0=%d %s_yn=%d", name, edge->y0, name, edge->yn);
    else
        append(buf, used, " %s_y0=na %s_yn=na", name, name);
    append(buf, used, " %s_ya=%d %s_mono=%d %s_adj=%d %s_det=%d %s_dur_us=%"PRId64
           " %s_ticks=%"PRId64" %s_win_capped=%d %s_reason=%s",
           name, edge->anchor, name, edge->mono, name, edge->adjacent, name, edge->detached,
           name, edge->duration_us, name, edge->ticks, name, edge->capped, name, edge->reason);
}

/* One event at a time. Its PRE is already reduced. POST is resolved
 * before the next black interval, a color change, window eviction or EOF. */
static void emit(AVFilterContext *ctx, const char *boundary, int capped)
{
    VideoQC *s = ctx->priv;
    Interval *b = &s->black;
    Edge post = { 0 };
    char buf[LINE_SIZE];
    size_t used = 0;

    if (!b->frames || s->failure)
        return;
    summarize(s, &post, 0, b->last_y, boundary, capped);
    if (s->failure)
        return;
    append(buf, &used, "vqc_black seq=%d cfg=%08"PRIx32" start_pts=%"PRId64
           " end_pts=%"PRId64" tb=%d/%d close=%s frames=%"PRIu64
           " sub_ppm=%"PRIu64" legal_ppm=%"PRIu64" near_ppm=%"PRIu64
           " ent_milli=%"PRIu64, s->emitted, s->cfg, b->start, b->end,
           s->tb.num, s->tb.den, b->close, b->frames, b->sub / b->frames,
           b->legal / b->frames, b->near / b->frames, half_even(b->entropy, b->frames));
    if (b->pre.n && post.n) {
        append(buf, &used, " bc_milli=%d", similarity(s, &b->pre.outer, &post.outer));
        if (s->grid)
            append(buf, &used, " gdiff_milli=%d", grid_diff(&b->pre.outer, &post.outer, 0));
        else
            append(buf, &used, " gdiff_milli=na");
    } else {
        append(buf, &used, " bc_milli=na gdiff_milli=na");
    }
    append_edge(buf, &used, "pre", &b->pre);
    append_edge(buf, &used, "post", &post);
    if (used >= LINE_SIZE) {
        fail(s, "format_overflow");
        return;
    }
    report(ctx, buf);
    s->emitted++;
    *b = (Interval){ 0 };
}

static void close_interval(VideoQC *s, int64_t pts, const char *reason)
{
    Interval *b = &s->black;
    if (!b->frames || b->close)
        return;
    b->end = pts;
    b->close = reason;
    if (s->emitted >= s->max_events) {
        s->dropped++;
        *b = (Interval){ 0 };
    }
}

static void observe(AVFilterContext *ctx, const AVFrame *frame)
{
    VideoQC *s = ctx->priv;
    Observation point = { 0 };
    uint64_t counts[4] = { 0 };
    Interval *b = &s->black;
    Gap *gap = &s->gap;

    measure(s, frame, &point, counts);
    if ((counts[SUB] + counts[LEGAL] + counts[NEAR]) * PPM / s->pixels < 980000) {
        close_interval(s, frame->pts, "frame");
        if (b->frames && gap->count) {
            uint64_t ticks = span(frame->pts, outward(gap, 0, 0)->pts);
            if (ticks > INT64_MAX / 2)
                fail(s, "clock_anom");
            else if (gap->count == WINDOW || !at_most(s, ticks, 2000))
                emit(ctx, "none", at_most(s, ticks, 2000));
        }
        push(gap, &point);
        return;
    }
    if (b->close)
        emit(ctx, "none", 0);
    if (s->failure)
        return;
    if (!b->frames) {
        int capped = gap->wrapped &&
                     at_most(s, span(gap->evicted_pts, outward(gap, 1, 0)->pts), 2000);
        b->start = frame->pts;
        summarize(s, &b->pre, 1, point.y, s->left_boundary, capped);
        gap->first = gap->count = gap->wrapped = 0;
    }
    b->frames++;
    b->sub   += counts[SUB]   * PPM / s->pixels;
    b->legal += counts[LEGAL] * PPM / s->pixels;
    b->near  += counts[NEAR]  * PPM / s->pixels;
    b->entropy += entropy(s, &point);
    b->last_y = point.y;
}

static void finish(AVFilterContext *ctx)
{
    VideoQC *s = ctx->priv;
    char buf[LINE_SIZE];
    size_t used = 0;
    if (s->done)
        return;
    s->done = 1;
    if (s->end_pts == AV_NOPTS_VALUE)
        fail(s, "missing_end");
    if (s->failure && !strcmp(s->failure, "clock_anom"))
        s->clock_anom = 1;
    append(buf, &used, "vqc_done ver=1 stream=%d cfg=%08"PRIx32" ok=%d reason=%s",
           s->stream, s->cfg, !s->failure, s->failure ? s->failure : "none");
    if (s->first_pts != AV_NOPTS_VALUE)
        append(buf, &used, " first_pts=%"PRId64, s->first_pts);
    else
        append(buf, &used, " first_pts=na");
    if (s->end_pts != AV_NOPTS_VALUE)
        append(buf, &used, " end_pts=%"PRId64, s->end_pts);
    else
        append(buf, &used, " end_pts=na");
    append(buf, &used, " tb=%d/%d frames=%"PRIu64" emitted=%d c_dropped=%"PRIu64
           " clock_anom=%d color_chg=%"PRIu64, s->tb.num, s->tb.den, s->frames,
           s->emitted, s->dropped, s->clock_anom, s->color_changes);
    if (used >= LINE_SIZE || (s->failure && !strcmp(s->failure, "format_overflow")))
        snprintf(buf, sizeof(buf), "vqc_done ver=1 stream=%d ok=0 reason=format_overflow", s->stream);
    report(ctx, buf);
}

static void inspect(AVFilterContext *ctx, const AVFrame *frame)
{
    VideoQC *s = ctx->priv;
    if (frame->flags & AV_FRAME_FLAG_QC_END_PADDING) {
        /* The clone is only a clock sentinel, never a picture sample. */
        if (!s->frames || frame->pts == AV_NOPTS_VALUE || frame->pts <= s->last_pts ||
            span(frame->pts, s->last_pts) > INT64_MAX / 2) {
            fail(s, "clock_anom");
        } else {
            s->end_pts = frame->pts;
            close_interval(s, frame->pts, "padding");
            emit(ctx, "end", 0);
        }
        finish(ctx);
        return;
    }
    if (frame->pts == AV_NOPTS_VALUE ||
        (s->frames && (frame->pts <= s->last_pts || span(frame->pts, s->last_pts) > INT64_MAX / 2))) {
        fail(s, "clock_anom");
        return;
    }
    if (!s->frames) {
        s->format = frame->format;
        s->depth = luma_depth(frame->format);
        if (!s->depth) {
            fail(s, "unsupported_pix_fmt");
            return;
        }
        s->big_endian = !!(av_pix_fmt_desc_get(s->format)->flags & AV_PIX_FMT_FLAG_BE);
        s->first_pts = frame->pts;
        s->left_boundary = "start";
        configure_color(ctx, frame, 1);
    } else if (s->range != frame->color_range || s->trc != frame->color_trc) {
        close_interval(s, frame->pts, "color_change");
        emit(ctx, "color_change_boundary", 0);
        if (s->failure)
            return;
        s->gap.first = s->gap.count = s->gap.wrapped = 0;
        s->left_boundary = "color_change_boundary";
        configure_color(ctx, frame, 0);
    }
    if (s->failure)
        return;
    if (frame->format != s->format || frame->width != s->width || frame->height != s->height ||
        !frame->data[0] || FFABS((int64_t)frame->linesize[0]) < (int64_t)s->width * (s->depth == 8 ? 1 : 2)) {
        fail(s, "unsupported_pix_fmt");
        return;
    }
    if (s->frames >= UINT64_MAX / PPM) {
        fail(s, "scratch_limit");
        return;
    }
    s->last_pts = frame->pts;
    s->frames++;
    observe(ctx, frame);
}

static int config_input(AVFilterLink *link)
{
    VideoQC *s = link->dst->priv;
    s->tb = link->time_base;
    s->first_pts = s->end_pts = AV_NOPTS_VALUE;
    s->width = link->w;
    s->height = link->h;
    s->pixels = (uint64_t)s->width * s->height;
    s->grid = s->width >= 8 && s->height >= 4;
    if (s->tb.num <= 0 || s->tb.den <= 0)
        fail(s, "clock_anom");
    if (s->width <= 0 || s->height <= 0 || s->pixels > INT_MAX || s->width > INT_MAX / 2)
        fail(s, "scratch_limit");
    return 0;
}

static int activate(AVFilterContext *ctx)
{
    AVFilterLink *in = ctx->inputs[0], *out = ctx->outputs[0];
    VideoQC *s = ctx->priv;
    AVFrame *frame;
    int status, ret;
    int64_t pts;

    FF_FILTER_FORWARD_STATUS_BACK(out, in);
    ret = ff_inlink_consume_frame(in, &frame);
    if (ret < 0)
        return ret;
    if (ret > 0) {
        if (!s->failure && !s->done)
            inspect(ctx, frame);
        if (!s->failure)
            return ff_filter_frame(out, frame);
        av_frame_free(&frame);
        ff_filter_set_ready(ctx, 100);
        return 0;
    }
    if (ff_inlink_acknowledge_status(in, &status, &pts)) {
        if (status == AVERROR_EOF)
            finish(ctx);
        ff_outlink_set_status(out, status, pts);
        return 0;
    }
    FF_FILTER_FORWARD_WANTED(out, in);
    return FFERROR_NOT_READY;
}

static const AVFilterPad inputs[] = {
    { .name = "default", .type = AVMEDIA_TYPE_VIDEO, .config_props = config_input },
};

const FFFilter ff_vf_videoqc = {
    .p.name = "videoqc",
    .p.description = NULL_IF_CONFIG_SMALL("Measure File QC shadow video evidence."),
    .p.priv_class = &videoqc_class,
    .priv_size = sizeof(VideoQC),
    .activate = activate,
    FILTER_INPUTS(inputs),
    FILTER_OUTPUTS(ff_video_default_filterpad),
    .flags_internal = FF_FILTER_FLAG_DYNAMIC_FRAME_PARAMS,
};
