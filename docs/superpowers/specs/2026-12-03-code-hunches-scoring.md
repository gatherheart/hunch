# Code hunches: measuring usefulness and calibrating ratings (draft)

These formulas measure whether a code hunch was useful, and correct for the main agent's inflated ratings. hunch only prepares material and makes no decisions, so every calculation runs on logs, with no model.

Companion to [2026-12-03-code-hunches-design.md](2026-12-03-code-hunches-design.md).

---

## 0. Symbols

| Symbol | Meaning | Start value |
|---|---|---|
| $i$ | One hunch (hunch event number) | |
| $p$ | Prediction pattern (a kind of hunch, e.g. "identifier in the prompt → its definition") | |
| $S_i$ | Items in hunch $i$ (file + line range, symbol, URL) | |
| $U_i$ | Items of $S_i$ the main agent actually used | |
| $o_i$ | Observed usefulness of hunch $i$, $0 \le o_i \le 1$ | |
| $r_i$ | Rating from the main agent, $r_i \in \{0, 1, 2\}$ (may be missing) | |
| $c(r)$ | Calibrated value of rating $r$: "what a rating of $r$ is really worth" | |
| $\bar{o}$ | Weighted mean of $o_i$ over all rated hunches (prior for $c(r)$) | |
| $y_i$ | Final score of hunch $i$ ($o_i$ blended with $c(r_i)$) | |
| $u_p$ | Usefulness of pattern $p$ (whether to keep giving this kind of hunch) | |
| $w_i$ | Weight of hunch $i$ (smaller as it gets older) | |
| $\text{age}_i$ | Number of hunch events since hunch $i$ | |
| $H$ | Half-life, in hunch events | 200 |
| $b$ | Prior strength for rating calibration | 5 |
| $\kappa$ | How much to trust the main agent's rating | 0.5 |
| $a$ | Prior strength for pattern usefulness | 5 |
| $u_0$ | Prior for pattern usefulness | 0.3 |
| $\tau$ | Threshold for preparing a hunch and showing a notice | 0.15 |

---

## 1. Observed usefulness $o_i$: from the main agent's actions

### 1.1 Each hunch carries an item list

```
hunch h12 = S:
  - file    src/scheduler.ts  lines 120–180
  - symbol  fetchForClaude
  - file    src/cache.ts      lines 40–75
```

### 1.2 Collecting the main agent's actions

| What | How |
|---|---|
| `Read`, `Grep`, `Glob`, `Edit`, `Write` calls | PostToolUse hook → hunch server |
| The main agent's answer text | New lines of the session transcript (`transcript_path`), read incrementally |

Observation window: from the hunch until **the next user message**.

### 1.3 Was an item used?

| Action | Match |
|---|---|
| `Read` | Same file, and the lines read overlap the item's line range |
| `Grep` | The search pattern contains the item's symbol name |
| `Edit` / `Write` | Same file modified (strongest signal) |
| Answer text | Mentions the file path or symbol name |

### 1.4 Formula

$$
o_i = \frac{|U_i|}{|S_i|}
$$

What counts toward $U_i$ depends on whether the hunch was pulled.

| Case | Items counted in $U_i$ | Used for |
|---|---|---|
| Hunch **not** pulled | Items the main agent later `Read`/`Grep`ped **itself** | Prediction accuracy |
| Hunch pulled | Items the main agent **edited** or **used in its answer** | Ground truth for $c(r)$ |

> **Why split:** when a hunch works, the main agent doesn't search for those items itself. Measured only by "did it search for them", a successful hunch would score $o_i = 0$.

**Example:** after pulling hunch h12, the main agent edits `scheduler.ts`, mentions `fetchForClaude` in its answer, and never touches `cache.ts`:

$$
o_{h12} = \frac{2}{3} = 0.67
$$

### 1.5 Why this form

- **A ratio (precision):** the denominator is the number of items given, so every unused item lowers the score. A hunch takes up the main agent's context, so short, accurate hunches should score higher.
- **Not "was anything used" (0 or 1):** then one hit out of ten items would score full marks, and hunch would learn to pad.
- **Not recall (how much of what was needed we gave):** we can't know everything the main agent needed. We only know what we gave.
- **Range 0–1:** every later formula treats $o_i$ like a success probability. Values must share a scale to be blended and averaged.

---

## 2. Weight $w_i$: older records count less

$$
w_i = 2^{-\text{age}_i / H}
$$

| $\text{age}_i$ | $w_i$ ($H = 200$) |
|---|---|
| 0 | 1.0 |
| 200 | 0.5 |
| 400 | 0.25 |
| 600 | 0.125 |

- Age is counted in **hunch events**, not time. A few days without use don't shrink the record.
- In code, multiply the running totals by $\lambda = 2^{-1/H}$ and add the new value. No history needs to be kept.

$$
N \leftarrow \lambda N + w_{\text{new}}, \qquad X \leftarrow \lambda X + w_{\text{new}} \cdot x_{\text{new}}
$$

- Rating habits change with the model, so $c(r)$ is learned **per model ID**.

### 2.1 Why this form

- **Exponential decay:** the only decay that updates with a single multiplication by $\lambda$. Only two numbers ($N$, $X$) are stored, and no history.
- **Compared with alternatives**

| Method | Problem |
|---|---|
| Last $K$ only (sliding window) | Must store $K$ records. Values jump when a record drops out at position $K$ |
| $1/\text{age}$ | The tail is so long that old records are never really forgotten |
| No decay | Old statistics dominate even after the model or habits change |

- **Stated as a half-life $H$:** "a record from 200 events ago counts half" reads more easily than $\lambda = 0.995$.
- **Hunch events, not time:** use is irregular. With time-based decay, a week off would erase the record although nothing changed.

---

## 3. Rating calibration $c(r)$: "what is a 2 really worth?"

Used only for pulled hunches (the only ones the main agent can rate).

$$
c(r) = \frac{\displaystyle\sum_{i:\, r_i = r} w_i\, o_i \;+\; b\, \bar{o}}{\displaystyle\sum_{i:\, r_i = r} w_i \;+\; b}
\qquad
\bar{o} = \frac{\displaystyle\sum_{i:\, r_i \text{ given}} w_i\, o_i}{\displaystyle\sum_{i:\, r_i \text{ given}} w_i}
$$

Then the monotonic constraint $c(0) \le c(1) \le c(2)$ is applied (section 3.2).

- **$r$ does not enter the formula as a number.** The $i:\, r_i = r$ under $\sum$ is a **filter**: "sum only the hunches rated $r$". So $c$ is a **lookup table** with one cell per rating: $c(0)$, $c(1)$, $c(2)$. Ratings run 0–2, so there is no $c(3)$.
- If the main agent almost always rates 2, $c(2)$ falls toward the real average usefulness.
- $b$ pulls cells with few records toward the overall mean $\bar{o}$. This is Beta smoothing, the same as hunch's current $(\text{opens}+1)/(\text{searches}+2)$.

**Example:** 26 rated hunches (all weights 1)

$$
\bar{o} = \frac{8.0 + 0.4 + 0.0}{26} = 0.32, \qquad b\,\bar{o} = 5 \times 0.32 = 1.62
$$

| $r$ | Count | Sum of $o_i$ | $c(r)$ before constraint | After constraint |
|---|---|---|---|---|
| 2 | 20 | 8.0 | $(8.0 + 1.62)/(20 + 5) = 0.38$ | **0.38** |
| 1 | 4 | 0.4 | $(0.4 + 1.62)/(4 + 5) = 0.22$ | **0.23** |
| 0 | 2 | 0.0 | $(0.0 + 1.62)/(2 + 5) = 0.23$ | **0.23** |

→ The main agent's "2 (used it right away)" is really worth 0.38, and 0 and 1 can't be told apart (both 0.23).

> **Why not normalize (min-max, z-score):** normalization rescales ratings using only the ratings themselves. $c(r)$ learns what a rating **means**, measured against outside ground truth $o$. It is less a normalization than a regression that predicts real usefulness from the rating.

| Method | Calculation | Problem |
|---|---|---|
| min-max | $(r - \min)/(\max - \min)$ | On a 0–2 scale this is just $r/2$, so 2 = 1.0. **The inflation stays.** Divides by zero if every rating is 2 |
| z-score | $(r - \text{mean})/\text{std}$ | Output is not 0–1, so it can't be blended with $o$. Standard deviation is 0 if every rating is 2. **It is relative: even if hunch improves and every hunch is useful, half is pushed below average** |
| $c(r)$ calibration | Real mean $o$ of hunches rated $r$ | Anchored to ground truth, so the scale is absolute. Can express non-linear relations such as "0 and 1 are both nearly useless" |

### 3.2 Monotonic constraint (isotonic regression)

A higher rating meaning lower usefulness makes no sense, so $c(0) \le c(1) \le c(2)$ is enforced.

**Method (PAV, Pool Adjacent Violators):** if two neighboring cells are out of order, merge them: put their average, weighted by denominator, in both cells. Repeat until nothing is out of order. With three cells this takes at most two passes.

$$
c(0) = c(1) = \frac{c(0)\,(N_0 + b) + c(1)\,(N_1 + b)}{(N_0 + b) + (N_1 + b)}
\qquad N_r = \sum_{i:\, r_i = r} w_i
$$

**Example (table above):** before the constraint, $c(0) = 0.231 > c(1) = 0.224$, so

$$
c(0) = c(1) = \frac{0.231 \times 7 + 0.224 \times 9}{7 + 9} = \frac{3.63}{16} = 0.23
$$

### 3.3 Why this form

- **Core idea:** don't trust the rating as a number. Treat it as a **label**, and measure with $o$ how often hunches with that label was really used. This is calibration by histogram binning, as in machine learning.
- **$o$ as ground truth:** it is the only signal confirmed by actions, independent of the model's self-assessment.
- **Three rating levels:** each level is averaged separately, so more levels mean fewer records per level and noisier values.
- **What $+\,b\,\bar{o}$ and $+\,b$ mean (Beta smoothing):** pretend we already saw $b$ virtual hunches at the usual level $\bar{o}$.

| Real records at that level | Result |
|---|---|
| 0 | $c(r) = \bar{o}$ (knowing nothing about that rating, assume the usual level) |
| $b$ = 5 | Exactly halfway between that level's real mean and $\bar{o}$ |
| 50 | Close to that level's real mean |

- **Why the prior is $\bar{o}$, not 0.5:** the first draft used 0.5. With 0.5, a level with few records (a rarely given 0) is pulled hard toward a neutral 0.5 and can end up above 1 (in the draft example, $c(0) = 0.36 > c(1) = 0.32$). A level with few records is better read as "the usual level" than as "unknown (0.5)".
- **Why the constraint as well:** even with $\bar{o}$, few records can put the levels out of order (0.231 > 0.224 above). The order is known in advance, so it is enforced.
- **Why multiply by $w_i$:** when a new model rates differently, the calibration must follow the new habit.

### 3.4 How much does one failure lower it?

The question: "if hunches rated 2 keep succeeding and then fails once, doesn't the average drop too far?" Suppose $N$ hunches rated 2 all had $o = 1$, and one with $o = 0$ is added ($b = 5$, $\bar{o} = 0.8$):

| Existing records $N$ | $c(2)$ before | $c(2)$ after | Drop |
|---|---|---|---|
| 2 | 0.86 | 0.75 | 0.11 |
| 5 | 0.90 | 0.82 | 0.08 |
| 20 | 0.96 | 0.92 | 0.04 |
| 100 | 0.99 | 0.98 | 0.01 |

$$
\text{drop} \approx \frac{c_{\text{before}}}{N + b + 1}
$$

- The more records, the smaller the effect of one failure.
- With few records, the prior $b$ cushions it. Without $b$, $N = 2$ would drop from 1.0 to 0.67; with $b = 5$ it drops only 0.11.
- The next success almost restores it, and decay keeps shrinking the failure's weight.

**Why a mean:** $c(2)$ estimates the **probability** that a hunch rated 2 is used, and the mean is the right estimator for a probability. $o$ is bounded to 0–1, so no outlier can wreck the mean, and medians or trimmed means are not needed. Ignoring failures would bring back the inflated "2 = almost always used", the very problem this fixes.

**The knob is $b$.** With $b = 10$, the drop at $N = 5$ shrinks from 0.08 to about 0.05, but the estimate also follows real change more slowly. Start at $b = 5$ and tune with replay.

---

## 4. Final score $y_i$: blending observation and rating

$$
y_i =
\begin{cases}
\dfrac{o_i + \kappa \, c(r_i)}{1 + \kappa} & \text{if the main agent rated it} \\[2ex]
o_i & \text{if not}
\end{cases}
$$

**Example:** $o_i = 1$ and a rating of 2 ($c(2) = 0.38$, $\kappa = 0.5$):

$$
y_i = \frac{1 + 0.5 \times 0.38}{1.5} = \frac{1.19}{1.5} = 0.79
$$

### 4.1 Why this form

- **A weighted mean:** $o_i$ and $c(r_i)$ are two noisy measurements of the same thing (was this hunch useful), taken in different ways. The simplest way to combine them is a mean weighted by trust.
- **What $\kappa$ means:** how much to trust the rating relative to the observation. 0.5 means half as much. The optimum is to weight each measurement by the inverse of its variance (inverse-variance weighting), which can be estimated once records accumulate.
- **Dividing by $1 + \kappa$:** keeps the result in 0–1.
- **$c(r_i)$, not $r_i$:** plugging in $r_i / 2$ would bring the inflation straight back. The calibrated value is on the same scale as $o_i$.
- **What the rating adds:** observation misses a hunch that was read and used only in reasoning ($o_i = 0$). If the main agent rates it 2, $y_i$ rises above 0. The rating fills the gap in observation.

---

## 5. Pattern usefulness $u_p$: keep giving this kind of hunch?

$$
u_p = \frac{\displaystyle\sum_{i \in p} w_i\, y_i \;+\; a\, u_0}{\displaystyle\sum_{i \in p} w_i \;+\; a}
$$

- Only patterns with $u_p \ge \tau$ prepare hunches and show a one-line notice.
- With no records, $u_p = u_0 = 0.3$, so every pattern is tried at first. This plays the role of hunch's current cold start.

**Example:** four hunches for the pattern "identifier in the prompt → its definition" (weights 1, 0.9, 0.8, 0.5)

| Hunch | $w_i$ | $y_i$ | $w_i y_i$ |
|---|---|---|---|
| 1 | 1.0 | 0.79 | 0.79 |
| 2 | 0.9 | 0.00 | 0.00 |
| 3 | 0.8 | 0.67 | 0.54 |
| 4 | 0.5 | 1.00 | 0.50 |
| Sum | 3.2 | | 1.83 |

$$
u_p = \frac{1.83 + 5 \times 0.3}{3.2 + 5} = \frac{3.33}{8.2} = 0.41 \;\ge\; \tau = 0.15
$$

→ The pattern stays on.

### 5.1 Why this form

- **The same Beta smoothing as section 3:** pretend we already saw $a$ virtual hunches with usefulness $u_0$. It has the same structure as hunch's current $\text{rate}(i) = (\text{opens}+1)/(\text{searches}+2)$, so the concept carries over from the existing code.
- **Why $u_0 = 0.3$ is above $\tau = 0.15$ (optimistic start):** a new pattern clears the threshold with no records, so it gets tried. Usefulness can only be learned by trying. This is the same reason as hunch's cold start (the first 20 searches prefetch ranks 1–2 at 0.3).
- **Why $a = 5$:** once the weights sum to about 5, records and prior count equally. That is enough that a few unlucky results don't switch a pattern off, without waiting too long.
- **A side effect of decay: switched-off patterns are retried automatically.** Once $u_p < \tau$, the pattern makes no hunches and gets no new records. But $w_i$ decays with the **global** hunch count, so the weight of that pattern's old records keeps shrinking:

$$
u_p = \frac{\lambda^n X + a\,u_0}{\lambda^n N + a} \;\xrightarrow{\;n \to \infty\;}\; u_0 = 0.3 \;>\; \tau
$$

  Over time the pattern is tried again. A pattern that becomes useful again after things change is never discarded for good, and no separate exploration rule (such as $\varepsilon$-greedy) is needed.
- **Why $\tau = 0.15$:** a start value taken from hunch's current threshold. Tune it with transcript replay.

---

## 6. Three metrics

| Metric | Formula | Source |
|---|---|---|
| Prediction accuracy | Mean $o_i$ over hunches that were not pulled | Session transcripts (can be scored offline by replay) |
| Steering effect | $\dfrac{\text{hunches pulled after a notice}}{\text{notices}}$ | Live log |
| Perceived usefulness | $c(r)$ (calibrated rating) | The `hunch` tool's `rating` argument |

Disagreement between metrics is informative too. High prediction accuracy with low perceived usefulness, for example, means the predictions are right but the hunches are badly put together.

---

## 7. Limits

| Error | Direction | Cause |
|---|---|---|
| Read and used only in reasoning | $o_i$ too low | No action, nothing to observe |
| The main agent would have looked at the file anyway | $o_i$ too high (pulled hunch) | Can't tell whether the hunch caused it |

The two errors point in opposite directions and partly cancel, and the rating $r_i$ fills the gap as a third signal. The start values ($H$, $b$, $\kappa$, $a$, $u_0$, $\tau$) are tuned later with transcript replay.
