/*
 * bitovp File QC shadow audio observations (Rev 4.0).
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * This branch receives packed doubles with one tick per sample. Only real,
 * complete analysis windows contribute. EOF is acknowledged in activate(),
 * never inferred from destruction of a filter or a cancelled graph.
 */
#include <inttypes.h>
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include "libavutil/channel_layout.h"
#include "libavutil/common.h"
#include "libavutil/mem.h"
#include "libavutil/opt.h"
#include "audio.h"
#include "avfilter.h"
#include "filters.h"

#define LINE_BYTES 1024
#define MEMORY_BUDGET (512 * 1024)
#define RAMP_LIMIT 512
#define AR_HISTORY 128
#define WARMUP 120
#define DB_INF INT_MIN
#define DB_MISSING INT_MAX
#define HUM_BINS 12

typedef struct Bin {
    double power, smooth, minimum, temporary, probability, noise;
} Bin;

typedef struct Complex {
    double re, im;
} Complex;

typedef struct Energy {
    double power;
    int64_t zero;
} Energy;

typedef struct Drop {
    int64_t count, start, end;
    Energy signal;
    double ref;
} Drop;

typedef struct Channel {
    char name[12];
    int main, peer, center;
    int64_t last_active;
    double *pcm;
    /* ceil(Wc/Hc) <= 3, including rates where Wc == 2*Hc + 1. */
    Energy window[3], tail;
    int rms;
    Drop drop;
    double z1[HUM_BINS], z2[HUM_BINS];
} Channel;

typedef struct Mute {
    int active, pre_rms, spike, clamped;
    int64_t start, zero;
} Mute;

typedef struct Ramp {
    int n, y0, yn, anchor, anchor_inf, mono, adj, detached;
    int64_t sx, sxx, sy, syy, sxy, dur_us;
} Ramp;

typedef struct Low {
    int open, pending, eof, underflow, overscale;
    int64_t start, end, zero, sub;
    int floor_pre, floor_in, last_rms;
    double power;
    Ramp pre, post;
    int hum_pos, hum_failed[4];
    int64_t hum_windows;
    double previous[4];
} Low;

typedef struct AudioQCContext {
    const AVClass *class;
    int stream, max_events, low_min_ms, channel_conflict;
    int sr, channels, mains, fft, hop, history, pre_samples;
    int ch_hop, ch_window, fl, fr;
    int64_t min_samples;
    unsigned cfg;
    const char *reason;
    int emitted, done, started;
    int64_t dropped, origin, expected, samples, total_zero, nonfinite, clock_anom;

    Channel *ch;
    double *pcm, *pre_power;
    Complex *roots, *work;
    Bin *bins;
    int initialized, signal_hops, subwin;
    double coefficients[HUM_BINS];

    Mute mute;
    Low low;
    /* One non-low run supplies the previous POST and the next PRE. */
    int recent[RAMP_LIMIT], recent_pos, recent_count;
} AudioQCContext;

#define OFFSET(x) offsetof(AudioQCContext, x)
#define FLAGS (AV_OPT_FLAG_AUDIO_PARAM | AV_OPT_FLAG_FILTERING_PARAM)

static const AVOption audioqc_options[] = {
    { "stream", "media stream index", OFFSET(stream), AV_OPT_TYPE_INT, {.i64=0}, 0, INT_MAX, FLAGS },
    { "max_events", "maximum detail records", OFFSET(max_events), AV_OPT_TYPE_INT, {.i64=3200}, 0, 3200, FLAGS },
    { "channel_conflict", "matched probes disagree on channel count", OFFSET(channel_conflict), AV_OPT_TYPE_BOOL, {.i64=0}, 0, 1, FLAGS },
    { "low_min_ms", "minimum low-level duration in ms", OFFSET(low_min_ms), AV_OPT_TYPE_INT, {.i64=2000}, 0, INT_MAX, FLAGS },
    { NULL }
};

AVFILTER_DEFINE_CLASS(audioqc);

static void degrade(AudioQCContext *s, const char *reason)
{
    if (!s->reason)
        s->reason = reason;
}

/* Round nonnegative rational coordinates without first converting to double. */
static int64_t rounded(int64_t num, int64_t den)
{
    int64_t q = num / den, r = num % den;
    return q + (r > den - r || (r == den - r && (q & 1)));
}

static int centidb(double power)
{
    return power > 0.0 ? (int)lrint(1000.0 * log10(power)) : DB_INF;
}

static const char *value(char buf[24], int v)
{
    if (v == DB_MISSING)
        return "na";
    if (v == DB_INF)
        return "-inf";
    snprintf(buf, 24, "%d", v);
    return buf;
}

static void record(AVFilterContext *ctx, const char *buf)
{
    /* An unrelated filter can have left a line open. Emit the prefix and
     * its entire message in one log callback, like the other File QC taps. */
    av_log(ctx, AV_LOG_INFO, "\n[%s @ %p] [info] %s\n", ctx->name, (void *)ctx, buf);
}

static void av_printf_format(3, 4) line(AVFilterContext *ctx, int event,
                                       const char *fmt, ...)
{
    AudioQCContext *s = ctx->priv;
    char buf[LINE_BYTES];
    va_list args;
    int n;

    if (event && s->reason)
        return;
    if (event && s->emitted >= s->max_events) {
        s->dropped++;
        return;
    }
    va_start(args, fmt);
    n = vsnprintf(buf, sizeof(buf), fmt, args);
    va_end(args);
    if (n < 0 || n >= sizeof(buf)) {
        degrade(s, "format_overflow");
        if (s->done) {
            snprintf(buf, sizeof(buf), "aqc_done ver=1 stream=%d cfg=%08x ok=0 reason=format_overflow",
                     s->stream, s->cfg);
            record(ctx, buf);
        }
        return;
    }
    record(ctx, buf);
    s->emitted += event;
}

static void uninit(AVFilterContext *ctx)
{
    AudioQCContext *s = ctx->priv;
    av_freep(&s->ch);
    av_freep(&s->pcm);
    av_freep(&s->pre_power);
    av_freep(&s->roots);
    av_freep(&s->work);
    av_freep(&s->bins);
}

static int peer_index(const AVChannelLayout *layout, enum AVChannel id)
{
    static const enum AVChannel pairs[][2] = {
        { AV_CHAN_FRONT_LEFT, AV_CHAN_FRONT_RIGHT },
        { AV_CHAN_SIDE_LEFT, AV_CHAN_SIDE_RIGHT },
        { AV_CHAN_BACK_LEFT, AV_CHAN_BACK_RIGHT },
        { AV_CHAN_TOP_FRONT_LEFT, AV_CHAN_TOP_FRONT_RIGHT },
        { AV_CHAN_TOP_BACK_LEFT, AV_CHAN_TOP_BACK_RIGHT },
    };

    for (int p = 0; p < FF_ARRAY_ELEMS(pairs); p++)
        for (int side = 0; side < 2; side++)
            if (pairs[p][side] == id)
                return av_channel_layout_index_from_channel(layout, pairs[p][!side]);
    return -1;
}

static void prepare_analysis(AudioQCContext *s, const AVChannelLayout *layout)
{
    static const int frequencies[HUM_BINS] = {
        50, 47, 53, 60, 57, 63, 100, 97, 103, 120, 117, 123
    };
    size_t size;

    if (s->channels < 1 || s->channels > 64 || s->sr < 247 ||
        s->sr > 384000) {
        degrade(s, "scratch_limit");
        return;
    }
    /* Count all owned memory before allocating. No allocation during input. */
    size = sizeof(*s) + s->channels * (sizeof(Channel) + s->history * sizeof(double)) +
           s->pre_samples * sizeof(double) + (s->hop + s->fft) * sizeof(Complex) +
           (s->hop + 1) * sizeof(Bin);
    if (size > MEMORY_BUDGET) {
        degrade(s, "scratch_limit");
        return;
    }
    s->ch = av_calloc(s->channels, sizeof(Channel));
    s->pcm = av_calloc(s->channels * s->history, sizeof(double));
    s->pre_power = av_calloc(s->pre_samples, sizeof(double));
    s->work = av_calloc(s->fft, sizeof(Complex));
    s->roots = av_calloc(s->hop, sizeof(Complex));
    s->bins = av_calloc(s->hop + 1, sizeof(Bin));
    if (!s->ch || !s->pcm || !s->pre_power || !s->work || !s->roots || !s->bins) {
        degrade(s, "scratch_limit");
        return;
    }
    s->fl = av_channel_layout_index_from_channel(layout, AV_CHAN_FRONT_LEFT);
    s->fr = av_channel_layout_index_from_channel(layout, AV_CHAN_FRONT_RIGHT);
    for (int c = 0; c < s->channels; c++) {
        Channel *ch = s->ch + c;
        enum AVChannel id = av_channel_layout_channel_from_index(layout, c);
        if (id == AV_CHAN_NONE || id == AV_CHAN_UNKNOWN || id == AV_CHAN_UNUSED) {
            degrade(s, "unknown_layout");
            return;
        }
        av_channel_name(ch->name, sizeof(ch->name), id);
        ch->pcm = s->pcm + c * s->history;
        ch->main = id != AV_CHAN_LOW_FREQUENCY && id != AV_CHAN_LOW_FREQUENCY_2;
        ch->center = id == AV_CHAN_FRONT_CENTER;
        ch->peer = peer_index(layout, id);
        ch->last_active = -51;
        s->mains += ch->main;
    }
    if (!s->mains) {
        for (int c = 0; c < s->channels; c++)
            s->ch[c].main = 1;
        s->mains = s->channels;
    }
    for (int i = 0; i < s->hop; i++) {
        double phase = 2.0 * M_PI * i / s->fft;
        s->roots[i] = (Complex){cos(phase), -sin(phase)};
    }
    for (int i = 0; i < HUM_BINS; i++)
        s->coefficients[i] = 2.0 * cos(2.0 * M_PI * frequencies[i] / s->sr);
}

static int config_input(AVFilterLink *in)
{
    AVFilterContext *ctx = in->dst;
    AudioQCContext *s = ctx->priv;
    char layout[256], config[384];
    int len;

    s->sr = in->sample_rate;
    s->channels = in->ch_layout.nb_channels;
    /* Nearest power of two to 1024 * sr / 48000; ties go to the smaller one. */
    s->fft = 16;
    while (s->fft < 4096 && (int64_t)s->sr * 1024 > s->fft * 72000)
        s->fft *= 2;
    s->hop = s->fft / 2;
    s->history = FFMAX(s->fft, AR_HISTORY);
    s->pre_samples = s->sr / 50;
    s->ch_window = s->sr / 5;
    s->ch_hop = s->sr / 10;
    s->min_samples = ((int64_t)s->sr * s->low_min_ms + 999) / 1000;
    s->origin = s->expected = AV_NOPTS_VALUE;

    len = av_channel_layout_describe(&in->ch_layout, layout, sizeof(layout));
    if (len <= 0 || len > sizeof(layout) ||
        in->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC ||
        strspn(layout, " 0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz+_.()-") != len - 1) {
        strcpy(layout, "unknown");
        degrade(s, "unknown_layout");
    }
    for (char *p = layout; *p; p++)
        if (*p == ' ')
            *p = '_';
    if (s->channel_conflict)
        degrade(s, "unknown_layout");
    if (in->time_base.num != 1 || in->time_base.den != s->sr)
        degrade(s, "invalid_time_base");
    if (!s->reason)
        prepare_analysis(s, &in->ch_layout);

    snprintf(config, sizeof(config), "1/%s/%d/%d/%d/%d/%d", layout, s->channels,
             s->sr, s->fft, s->low_min_ms, s->max_events);
    s->cfg = 2166136261u;
    for (const char *p = config; *p; p++)
        s->cfg = (s->cfg ^ (unsigned char)*p) * 16777619u;
    line(ctx, 0, "aqc_init ver=1 stream=%d cfg=%08x ch=%d layout=%s sr=%d fft=%d hop=%d low_min_ms=%d",
         s->stream, s->cfg, s->channels, layout, s->sr, s->fft, s->hop, s->low_min_ms);
    return 0;
}

/* In-place radix-2 DFT, sharing the twiddle table and work area across all
 * channels. No transform plans, architecture-specific scratch, or frame-time
 * allocations. Retain time-domain power separately for exact zero detection. */
static double spectrum(AudioQCContext *s, int start)
{
    const int n = s->fft, h = s->hop;
    const double norm = 1.0 / (0.375 * n * s->mains);
    Complex *work = s->work;
    double power = 0;

    for (int k = 0; k <= h; k++)
        s->bins[k].power = 0;
    for (int c = 0; c < s->channels; c++) {
        Channel *ch = s->ch + c;
        double sum = 0;

        if (!ch->main)
            continue;
        for (int i = 0, j = 0; i < n; i++) {
            double cosine = i < h ? s->roots[i].re : -s->roots[i - h].re;
            double x = 0.5 * (1.0 - cosine) * ch->pcm[(start + i) & (s->history - 1)];
            int bit = h;

            work[j] = (Complex){x, 0};
            sum += x * x;
            while ((j & bit) != 0) {
                j ^= bit;
                bit >>= 1;
            }
            j ^= bit;
        }
        power += sum;
        if (!sum)
            continue;
        for (int half = 1; half < n; half *= 2) {
            int stride = h / half;
            for (int i = 0; i < n; i += 2 * half) {
                for (int j = 0; j < half; j++) {
                    Complex w = s->roots[j * stride];
                    Complex a = work[i + j], b = work[i + j + half];
                    double re = w.re * b.re - w.im * b.im;
                    double im = w.re * b.im + w.im * b.re;

                    work[i + j] = (Complex){a.re + re, a.im + im};
                    work[i + j + half] = (Complex){a.re - re, a.im - im};
                }
            }
        }
        for (int k = 0; k <= h; k++) {
            double re = work[k].re, im = work[k].im;
            s->bins[k].power += (re * re + im * im) * (k == 0 || k == h ? 1 : 2);
        }
    }
    for (int k = 0; k <= h; k++)
        s->bins[k].power *= norm / n;
    return power * norm;
}

static int noise_floor(const AudioQCContext *s)
{
    double total = 0;

    if (s->signal_hops < WARMUP)
        return DB_MISSING;
    for (int i = 0; i <= s->hop; i++)
        total += s->bins[i].noise;
    return total > 0 ? av_clip(centidb(total), -12000, 0) : DB_INF;
}

static void update_mcra(AudioQCContext *s, int rms)
{
    int rollover;

    if (!s->initialized) {
        if (rms == DB_INF)
            return;
        for (int i = 0; i <= s->hop; i++) {
            Bin *b = s->bins + i;
            b->smooth = b->minimum = b->temporary = b->noise = b->power;
        }
        s->initialized = s->subwin = 1;
        s->signal_hops = rms > -8000;
        return;
    }
    if (s->signal_hops < WARMUP && rms > -8000)
        s->signal_hops++;
    /* Freeze the instant warm-up completes, even during a leading low run. */
    if (s->low.open && s->signal_hops == WARMUP)
        return;
    rollover = ++s->subwin == WARMUP;
    if (rollover)
        s->subwin = 0;
    for (int i = 0; i <= s->hop; i++) {
        Bin *b = s->bins + i;
        double present, alpha;

        b->smooth = 0.85 * b->smooth + (1 - 0.85) * b->power;
        b->minimum = FFMIN(b->minimum, b->smooth);
        b->temporary = FFMIN(b->temporary, b->smooth);
        if (rollover) {
            b->minimum = b->temporary;
            b->temporary = b->smooth;
        }
        present = b->minimum <= 1e-18 ? b->smooth > 5e-18 : b->smooth / b->minimum > 5;
        b->probability = 0.2 * b->probability + 0.8 * present;
        alpha = 0.85 + (1 - 0.85) * b->probability;
        b->noise = alpha * b->noise + (1 - alpha) * b->power;
    }
}

/* Non-overlapping one-second Goertzel windows within a low interval. Pool
 * power, never signed PCM, across main channels. Harmonics are measured but
 * cannot qualify a missing 50/60 Hz fundamental. */
static void hum_window(AudioQCContext *s)
{
    Low *low = &s->low;
    double power[HUM_BINS] = {0};
    double scale = 2.0 / (0.375 * s->sr * s->sr * s->mains);

    for (int c = 0; c < s->channels; c++) {
        Channel *ch = s->ch + c;
        if (!ch->main)
            continue;
        for (int k = 0; k < HUM_BINS; k++) {
            double a = ch->z1[k], b = ch->z2[k];
            double p = a * a + b * b - s->coefficients[k] * a * b;
            power[k] += FFMAX(p, 0.0) * scale;
            ch->z1[k] = ch->z2[k] = 0;
        }
    }
    for (int i = 0; i < 4; i++) {
        double p = power[3 * i], ref = 0.5 * (power[3 * i + 1] + power[3 * i + 2]);

        if (low->hum_failed[i] || p <= 1e-9 ||
            (ref > 1e-18 && 10 * log10(p / ref) < 15) ||
            (low->hum_windows && fabs(10 * log10(p / low->previous[i])) > 1.5))
            low->hum_failed[i] = 1;
        low->previous[i] = p;
    }
    low->hum_windows++;
    low->hum_pos = 0;
}

static const char *hum_result(const Low *low)
{
    if (low->hum_windows < 2)
        return "na";
    if (!low->hum_failed[0])
        return !low->hum_failed[1] ? "both_50_60" : "50hz";
    return !low->hum_failed[1] ? "60hz" : "none";
}

static void low_samples(AudioQCContext *s, int start)
{
    Low *low = &s->low;

    for (int i = 0; i < s->hop; i++) {
        int pos = (start + i) & (s->history - 1);
        double w = 0.5 * (1 - cos(2 * M_PI * low->hum_pos / s->sr));
        double peak = 0;

        for (int c = 0; c < s->channels; c++) {
            Channel *ch = s->ch + c;
            double x = ch->pcm[pos];
            peak = FFMAX(peak, fabs(x));
            if (!ch->main)
                continue;
            for (int k = 0; k < HUM_BINS; k++) {
                double next = w * x + s->coefficients[k] * ch->z1[k] - ch->z2[k];
                ch->z2[k] = ch->z1[k];
                ch->z1[k] = next;
            }
        }
        low->zero += peak == 0;
        low->sub += peak > 0 && peak <= 0x1p-22;
        if (++low->hum_pos == s->sr)
            hum_window(s);
    }
}

/* Walk both sides from the edge outwards. Only the final sufficient
 * statistics are chronological. Stop at a new low run, never bridge it. */
static Ramp ramp(AudioQCContext *s, int pre, int anchor)
{
    int y[RAMP_LIMIT], n = 0, reverse = 0, rise = 0, shoulder = 0;
    int detached = -1, good = 0, total = 0;
    Ramp r = { .y0 = DB_MISSING, .yn = DB_MISSING,
               .anchor = 12000 + av_clip(anchor, -12000, 0),
               .anchor_inf = anchor == DB_INF };

    for (int i = 0; i < s->recent_count && i * s->hop <= 2 * s->sr; i++) {
        int back = pre ? i + 1 : s->recent_count - i;
        int rms = s->recent[(s->recent_pos + RAMP_LIMIT - back) % RAMP_LIMIT];

        y[i] = 12000 + av_clip(rms, -12000, 0);
        if (i) {
            int delta = y[i] - y[i - 1];
            reverse += FFMAX(-delta, 0);
            if (delta < -5 || reverse > 15)
                break;
            if (delta > 5) {
                if (shoulder && detached < 0)
                    detached = i - 1;
                rise = i;
            } else if ((i - rise) * s->hop * 1000 > 120 * s->sr) {
                if (rise)
                    break;
                shoulder = 1;
            }
        }
        if (detached < 0)
            n = i + 1;
        if (rms > 0)
            s->low.overscale = 1;
    }
    if (detached >= 0)
        r.detached = rise - detached >= 3 &&
                     (rise - detached) * s->hop * 1000 >= 120 * s->sr &&
                     y[rise] - y[detached] >= 120;
    else if (rise)
        n = rise + 1;
    if (!n)
        return r;
    r.n = n;
    r.adj = !shoulder;
    r.y0 = y[pre ? n - 1 : 0];
    r.yn = y[pre ? 0 : n - 1];
    r.dur_us = rounded((int64_t)(n - 1) * s->hop * 1000000, s->sr);
    for (int i = 0; i < n; i++) {
        int x = pre ? n - 1 - i : i;
        r.sx += x;
        r.sxx += x * x;
        r.sy += y[i];
        r.syy += y[i] * y[i];
        r.sxy += x * y[i];
        if (i) {
            good += FFMAX(0, y[i] - y[i - 1]);
            total += abs(y[i] - y[i - 1]);
        }
    }
    r.mono = total ? rounded(1000LL * good, total) : 0;
    return r;
}

#define RAMP_FMT(p) \
    " " p "_n=%d " p "_sx=%"PRId64" " p "_sxx=%"PRId64" " p "_sy=%"PRId64 \
    " " p "_syy=%"PRId64" " p "_sxy=%"PRId64" " p "_y0=%s " p "_yn=%s " p "_ya=%d" \
    " " p "_ya_inf=%d " p "_mono=%d " p "_adj=%d " p "_det=%d " p "_dur_us=%"PRId64
#define RAMP_ARGS(r, a, b) \
    (r).n, (r).sx, (r).sxx, (r).sy, (r).syy, (r).sxy, value(a, (r).y0), \
    value(b, (r).yn), (r).anchor, (r).anchor_inf, (r).mono, (r).adj, (r).detached, (r).dur_us

static void emit_low(AVFilterContext *ctx)
{
    AudioQCContext *s = ctx->priv;
    Low *l = &s->low;
    int64_t hops = (l->end - l->start) / s->hop;
    char db[7][24];

    if (!l->pending)
        return;
    l->post = ramp(s, 0, l->last_rms);
    line(ctx, 1,
         "aqc_low seq=%d origin_pts=%"PRId64" start_s=%"PRId64" end_s=%"PRId64
         " sr=%d close=%s hops=%"PRId64" zero_s=%"PRId64" sub_s=%"PRId64
         " floor_st=%s floor_pre=%s floor_in=%s rms_in=%s hum=%s"
         RAMP_FMT("pre") RAMP_FMT("post") " underflow_clamped=%d overscale_clamped=%d",
         s->emitted, s->origin, l->start, l->end, s->sr, l->eof ? "eof" : "frame",
         hops, l->zero, l->sub, l->floor_in == DB_MISSING ? "warmup" : "ok",
         value(db[0], l->floor_pre), value(db[1], l->floor_in),
         value(db[2], centidb(l->power / hops)), hum_result(l),
         RAMP_ARGS(l->pre, db[3], db[4]), RAMP_ARGS(l->post, db[5], db[6]),
         l->underflow, l->overscale);
    l->pending = 0;
}

static void open_low(AVFilterContext *ctx, int64_t start, int rms)
{
    AudioQCContext *s = ctx->priv;
    Low *l = &s->low;

    emit_low(ctx);
    *l = (Low){ .open = 1, .start = start, .floor_pre = noise_floor(s) };
    l->pre = ramp(s, 1, rms);
    s->recent_count = s->recent_pos = 0;
    for (int c = 0; c < s->channels; c++) {
        memset(s->ch[c].z1, 0, sizeof(s->ch[c].z1));
        memset(s->ch[c].z2, 0, sizeof(s->ch[c].z2));
    }
}

static void close_low(AudioQCContext *s, int eof)
{
    Low *l = &s->low;

    l->open = 0;
    l->eof = eof;
    l->floor_in = noise_floor(s);
    l->pending = l->end - l->start >= s->min_samples;
}

static void analyze_hop(AVFilterContext *ctx)
{
    AudioQCContext *s = ctx->priv;
    Low *l = &s->low;
    int64_t start = s->samples - s->fft;
    int pos = start & (s->history - 1);
    double power = spectrum(s, pos);
    int rms = centidb(power);

    if (rms < -5000) {
        if (!l->open)
            open_low(ctx, start, rms);
        l->end = start + s->hop;
        l->power += power;
        l->last_rms = rms;
        l->underflow |= rms != DB_INF && rms < -12000;
        low_samples(s, pos);
    } else {
        if (l->open)
            close_low(s, 0);
        s->recent[s->recent_pos] = rms;
        s->recent_pos = (s->recent_pos + 1) % RAMP_LIMIT;
        if (s->recent_count < RAMP_LIMIT)
            s->recent_count++;
        if (l->pending && (s->recent_count == RAMP_LIMIT ||
                           s->recent_count * s->hop > 2 * s->sr))
            emit_low(ctx);
    }
    update_mcra(s, rms);
}

/* Called on the very first muted sample before it enters the history.
 * Strict greater-than gives ties to the lowest numbered main channel. */
static void predict_step(AudioQCContext *s, const double *sample)
{
    Mute *m = &s->mute;
    double r[5] = {0}, a[5] = {0};
    int mask = s->history - 1;
    int first = (s->samples - AR_HISTORY) & mask;
    int best = -1;
    double error, residual, spike;

    if (s->samples < AR_HISTORY)
        return;
    for (int c = 0; c < s->channels; c++) {
        const double *pcm = s->ch[c].pcm;
        double energy = 0;

        if (!s->ch[c].main)
            continue;
        for (int i = 0; i < AR_HISTORY; i++) {
            double x = pcm[(first + i) & mask];
            energy += x * x;
        }
        if (energy > r[0]) {
            best = c;
            r[0] = energy;
        }
    }
    r[0] /= AR_HISTORY;
    if (best < 0 || r[0] <= 1e-18)
        return;
    for (int k = 1; k <= 4; k++) {
        const double *pcm = s->ch[best].pcm;
        for (int i = k; i < AR_HISTORY; i++)
            r[k] += pcm[(first + i) & mask] * pcm[(first + i - k) & mask];
        r[k] /= AR_HISTORY;
    }
    error = r[0];
    for (int k = 1; k <= 4; k++) {
        double reflection = r[k], next[5];

        for (int j = 1; j < k; j++)
            reflection += a[j] * r[k - j];
        reflection = -reflection / error;
        if (fabs(reflection) >= 1.0 - 1e-9)
            return;
        for (int j = 1; j < k; j++)
            next[j] = a[j] + reflection * a[k - j];
        for (int j = 1; j < k; j++)
            a[j] = next[j];
        a[k] = reflection;
        error *= 1.0 - reflection * reflection;
        if (error <= 1e-18)
            return;
    }
    residual = sample[best];
    for (int k = 1; k <= 4; k++)
        residual += a[k] * s->ch[best].pcm[(first + AR_HISTORY - k) & mask];
    spike = 1000 * fabs(residual) / sqrt(error);
    m->clamped = spike > 999999;
    m->spike = m->clamped ? 999999 : lrint(spike);
}

static void close_mute(AVFilterContext *ctx, int eof)
{
    AudioQCContext *s = ctx->priv;
    Mute *m = &s->mute;
    int64_t length = s->samples - m->start;
    char db[24], spike[24];

    m->active = 0;
    if (length < (s->sr + 19) / 20)
        return;
    line(ctx, 1,
         "aqc_mute seq=%d origin_pts=%"PRId64" start_s=%"PRId64" end_s=%"PRId64
         " sr=%d close=%s zero_s=%"PRId64" sub_s=%"PRId64
         " pre_rms=%s step_drop=%d ar_st=%s ar_spike=%s ar_clamped=%d",
         s->emitted, s->origin, m->start, s->samples, s->sr, eof ? "eof" : "frame",
         m->zero, length - m->zero, value(db, m->pre_rms),
         m->pre_rms != DB_MISSING && m->pre_rms > -4500,
         m->spike == DB_MISSING ? "degenerate" : "ok", value(spike, m->spike), m->clamped);
}

static void observe_mute(AVFilterContext *ctx, const double *sample, double peak)
{
    AudioQCContext *s = ctx->priv;
    Mute *m = &s->mute;

    if (peak <= 0x1p-22) {
        if (!m->active) {
            *m = (Mute){ .active = 1, .start = s->samples,
                         .pre_rms = DB_MISSING, .spike = DB_MISSING };
            if (s->samples >= s->pre_samples) {
                double sum = 0;
                for (int i = 0; i < s->pre_samples; i++)
                    sum += s->pre_power[i];
                m->pre_rms = centidb(sum / s->pre_samples);
            }
            predict_step(s, sample);
        }
        m->zero += peak == 0;
    } else if (m->active) {
        close_mute(ctx, 0);
    }
}

static void close_drop(AVFilterContext *ctx, int c, int eof)
{
    AudioQCContext *s = ctx->priv;
    Channel *ch = s->ch + c;
    Drop *d = &ch->drop;
    int64_t length = d->end - d->start;
    char db[2][24];

    if (d->count && length >= 2 * s->sr) {
        line(ctx, 1,
             "aqc_ch_drop seq=%d origin_pts=%"PRId64" start_s=%"PRId64" end_s=%"PRId64
             " sr=%d close=%s ch=%d role=%s ref_role=%s win_cnt=%"PRId64
             " rms_ch=%s rms_ref=%s zero_s=%"PRId64,
             s->emitted, s->origin, d->start, d->end, s->sr, eof ? "eof" : "frame",
             c, ch->name, ch->center ? "FL_FR" : s->ch[ch->peer].name, d->count,
             value(db[0], centidb(d->signal.power / length)),
             value(db[1], centidb(d->ref / length)), d->signal.zero);
    }
    *d = (Drop){0};
}

static void analyze_channels(AVFilterContext *ctx, int64_t index)
{
    AudioQCContext *s = ctx->priv;
    int slot = index % 3;

    for (int c = 0; c < s->channels; c++) {
        Channel *ch = s->ch + c;
        ch->rms = centidb(ch->window[slot].power / s->ch_window);
    }
    for (int c = 0; c < s->channels; c++) {
        Channel *ch = s->ch + c;
        Drop *d = &ch->drop;
        int peer = ch->peer;

        if (ch->center && index - ch->last_active <= 50) {
            /* FC uses the stronger available reference in each window. */
            peer = s->fl;
            if (peer < 0 || (s->fr >= 0 &&
                s->ch[s->fr].window[slot].power > s->ch[peer].window[slot].power))
                peer = s->fr;
        }
        if (peer >= 0 && ch->rms < -7000 && s->ch[peer].rms > -4000) {
            /* The first window covers Wc samples; subsequent windows add
             * only the newly observed Hc. This also holds when Wc is odd. */
            Channel *ref = s->ch + peer;
            Energy add = d->count ? ch->tail : ch->window[slot];
            if (!d->count)
                d->start = index * s->ch_hop;
            d->end = s->samples;
            d->signal.power += add.power;
            d->signal.zero += add.zero;
            d->ref += d->count ? ref->tail.power : ref->window[slot].power;
            d->count++;
        } else if (d->count) {
            close_drop(ctx, c, 0);
        }
        if (ch->rms > -4500)
            ch->last_active = index;
    }
    for (int c = 0; c < s->channels; c++) {
        s->ch[c].window[slot] = (Energy){0};
        s->ch[c].tail = (Energy){0};
    }
}

static void observe_sample(AVFilterContext *ctx, const double *sample)
{
    AudioQCContext *s = ctx->priv;
    int slot = s->samples & (s->history - 1);
    int64_t latest = s->samples / s->ch_hop;
    int64_t oldest = s->samples < s->ch_window ? 0 :
                     (s->samples - s->ch_window) / s->ch_hop + 1;
    double power = 0, peak = 0;

    for (int c = 0; c < s->channels; c++) {
        double x = sample[c];
        if (!isfinite(x)) {
            s->nonfinite++;
            degrade(s, "nonfinite");
            return;
        }
        /* Leave headroom for squared FFT/Goertzel bins and accumulated
         * energies. Such a finite sample is far outside usable PCM. */
        if (fabs(x) > 1e100) {
            degrade(s, "numeric_overflow");
            return;
        }
        peak = FFMAX(peak, fabs(x));
    }
    observe_mute(ctx, sample, peak);
    s->total_zero += peak == 0;
    for (int c = 0; c < s->channels; c++) {
        Channel *ch = s->ch + c;
        double x = sample[c], p = x * x;

        ch->pcm[slot] = x;
        if (ch->main)
            power += p;
        for (int64_t w = oldest; w <= latest; w++) {
            ch->window[w % 3].power += p;
            ch->window[w % 3].zero += x == 0;
        }
        ch->tail.power += p;
        ch->tail.zero += x == 0;
    }
    s->pre_power[s->samples % s->pre_samples] = power / s->mains;
    s->samples++;
    if (s->samples >= s->ch_window && (s->samples - s->ch_window) % s->ch_hop == 0)
        analyze_channels(ctx, (s->samples - s->ch_window) / s->ch_hop);
    if (s->samples >= s->fft && !(s->samples & (s->hop - 1)))
        analyze_hop(ctx);
}

static void observe_frame(AVFilterContext *ctx, const AVFrame *frame)
{
    AudioQCContext *s = ctx->priv;
    const AVFilterLink *in = ctx->inputs[0];
    const double *pcm = (const double *)frame->data[0];

    /* Check every boundary, even when an earlier gap and a later overlap
     * cancel. Keep counting timestamp anomalies after dropping analysis. */
    if (in->time_base.num != 1 || in->time_base.den != s->sr ||
        frame->pts == AV_NOPTS_VALUE || frame->nb_samples <= 0 ||
        frame->pts > INT64_MAX - frame->nb_samples) {
        s->clock_anom++;
        degrade(s, "invalid_clock");
        s->expected = AV_NOPTS_VALUE;
        return;
    }
    if (!s->started) {
        s->started = 1;
        s->origin = frame->pts;
    } else if (frame->pts != s->expected) {
        s->clock_anom++;
        degrade(s, "clock_discontinuity");
    }
    s->expected = frame->pts + frame->nb_samples;
    if (s->reason)
        return;
    if (!pcm || frame->format != AV_SAMPLE_FMT_DBL || frame->sample_rate != s->sr ||
        av_channel_layout_compare(&frame->ch_layout, &in->ch_layout)) {
        degrade(s, "format_change");
        return;
    }
    if (s->samples > INT64_MAX - frame->nb_samples) {
        degrade(s, "sample_overflow");
        return;
    }
    for (int i = 0; i < frame->nb_samples && !s->reason; i++)
        observe_sample(ctx, pcm + (size_t)i * s->channels);
}

static void finish(AVFilterContext *ctx)
{
    AudioQCContext *s = ctx->priv;

    if (s->done)
        return;
    s->done = 1;
    if (!s->samples)
        degrade(s, "no_samples");
    if (!s->reason) {
        if (s->mute.active)
            close_mute(ctx, 1);
        for (int c = 0; c < s->channels; c++)
            if (s->ch[c].drop.count)
                close_drop(ctx, c, 1);
        if (s->low.open)
            close_low(s, 1);
        emit_low(ctx);
    }
    line(ctx, 0,
         "aqc_done ver=1 stream=%d cfg=%08x ok=%d reason=%s"
         " origin_pts=%"PRId64" end_pts=%"PRId64" sr=%d samples=%"PRId64
         " total_zero_s=%"PRId64" emitted=%d c_dropped=%"PRId64
         " nonfinite=%"PRId64" clock_anom=%"PRId64,
         s->stream, s->cfg, !s->reason, s->reason ? s->reason : "none",
         s->origin, s->expected, s->sr, s->samples, s->total_zero,
         s->emitted, s->dropped, s->nonfinite, s->clock_anom);
}

static int activate(AVFilterContext *ctx)
{
    AudioQCContext *s = ctx->priv;
    AVFilterLink *in = ctx->inputs[0], *out = ctx->outputs[0];
    AVFrame *frame;
    int status, ret;
    int64_t pts;

    FF_FILTER_FORWARD_STATUS_BACK(out, in);
    ret = ff_inlink_consume_frame(in, &frame);
    if (ret < 0)
        return ret;
    if (ret > 0) {
        observe_frame(ctx, frame);
        if (!s->reason)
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

static const AVFilterPad audioqc_inputs[] = {
    {
        .name         = "default",
        .type         = AVMEDIA_TYPE_AUDIO,
        .config_props = config_input,
    },
};

const FFFilter ff_af_audioqc = {
    .p.name        = "audioqc",
    .p.description = NULL_IF_CONFIG_SMALL("Collect independent File QC audio observations."),
    .p.priv_class  = &audioqc_class,
    .priv_size     = sizeof(AudioQCContext),
    .uninit        = uninit,
    .activate      = activate,
    FILTER_INPUTS(audioqc_inputs),
    FILTER_OUTPUTS(ff_audio_default_filterpad),
    FILTER_SINGLE_SAMPLEFMT(AV_SAMPLE_FMT_DBL),
};
