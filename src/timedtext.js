(function buildTimedText() {
  "use strict";
  var root = typeof globalThis !== "undefined" ? globalThis : this;
  var rules = root.UncensoredRules || (typeof require === "function" ? require("./rules") : null);

  if (!rules) {
    root.UncensoredTimedText = Object.freeze({});
    return;
  }

  var CENSORED_TOKEN_REGEX = rules.CENSORED_TOKEN_REGEX;
  var CENSORED_TOKEN_COUNT_REGEX = new RegExp(rules.CENSORED_TOKEN_REGEX.source, "gu");
  var CENSORED_TOKEN_EXACT_REGEX = new RegExp("^(?:" + rules.CENSORED_TOKEN_REGEX.source + ")$", "u");
  var SPOKEN_PIECE_REGEX = new RegExp(
    rules.CENSORED_TOKEN_REGEX.source + "|(?:(?!" + rules.CENSORED_TOKEN_REGEX.source + ")\\S)+",
    "gu"
  );
  // Audio scoring context: timed caption words from the 30 s before a slot (a
  // Whisper window) and the first caption word within 2 s after it.
  var PRECEDING_SECONDS = 30;
  var NEXT_WORD_SECONDS = 2;
  var deterministicAnalysisCache = null;

  function segmentText(seg) {
    return seg && typeof seg.utf8 === "string" ? seg.utf8 : "";
  }

  function getEventText(event) {
    return event.segs.map(segmentText).join("");
  }

  function countCensoredTokens(text) {
    CENSORED_TOKEN_COUNT_REGEX.lastIndex = 0;
    var matches = text.match(CENSORED_TOKEN_COUNT_REGEX);

    return matches ? matches.length : 0;
  }

  // A single marker can straddle JSON3 segments or rendered spans. Work
  // backwards in original coordinates and keep the word on the first "_"
  // (the timed part). With no callback, just reunite the marker for scoring.
  function replaceSegmentTokens(parts, replacementAt, text) {
    if (text === undefined) text = parts.join("");
    var matches = Array.from(text.matchAll(CENSORED_TOKEN_COUNT_REGEX));
    var result = parts.slice();
    var part = parts.length - 1;
    var end = text.length;

    for (var i = matches.length - 1; i >= 0; i--) {
      var match = matches[i];
      var anchor = match.index + match[0].indexOf("_");
      var word = replacementAt ? replacementAt(i, match[0], anchor) : match[0];
      if (word === undefined) continue;
      var start = match.index;
      var stop = start + match[0].length;
      // Some rules include the caption's own terminal mark in their result.
      if (replacementAt && stop < text.length && /[.!?]$/.test(word) && word.endsWith(text.charAt(stop))) {
        word = word.slice(0, -1);
      }
      while (part >= 0 && end > start) {
        var begin = end - parts[part].length;
        if (begin < stop) {
          result[part] = result[part].slice(0, Math.max(0, start - begin)) +
            (begin <= anchor && anchor < end ? word : "") + result[part].slice(stop - begin);
        }
        if (begin <= start) break;
        end = begin;
        part--;
      }
    }
    return result;
  }

  function spokenUnitCount(text) {
    var units = text.match(/[a-z0-9]+(?:['’][a-z0-9]+)*|\[\s*__\s*\]/giu);

    return units ? units.length : 0;
  }

  function eventDurationMs(payload, event, eventIndex, nextEventStarts) {
    var startMs = typeof event.tStartMs === "number" ? event.tStartMs : 0;
    var durationMs = typeof event.dDurationMs === "number" ? event.dDurationMs : 0;
    var nextStartMs = nextEventStarts[eventIndex];
    if (nextStartMs === undefined) {
      return durationMs;
    }

    // Fixed two-row caption pages report page lifetime as every event's
    // duration. Content alone cannot distinguish them from normal untimed
    // events (identical segs, line breaks, and overlap), so the page layout
    // is the only available tell. Override only where the lie is detectable:
    // a positive duration reaching past the next event's start.
    var fixedPage = durationMs > 0 && nextStartMs - startMs < durationMs &&
      payload.wpWinPositions && payload.wpWinPositions.some(function twoRows(position) {
        return position && position.rcRows === 2;
      }) && event.segs.every(function untimed(seg) { return typeof seg.tOffsetMs !== "number"; }) &&
      event.segs.some(function lineBreak(seg) { return String(seg.utf8 || "").indexOf("\n") !== -1; });

    return fixedPage || durationMs <= 0 ? nextStartMs - startMs : durationMs;
  }

  function tokenTimeSeconds(payload, event, eventIndex, seg, tokenOffset, eventText, nextEventStarts) {
    var startMs = typeof event.tStartMs === "number" ? event.tStartMs : 0;
    var offsetMs;
    var durationMs;
    var units;

    if (typeof seg.tOffsetMs === "number") {
      return (startMs + seg.tOffsetMs) / 1000;
    }

    durationMs = eventDurationMs(payload, event, eventIndex, nextEventStarts);

    units = spokenUnitCount(eventText);
    if (durationMs > 0 && units > 1) {
      offsetMs = durationMs * spokenUnitCount(eventText.slice(0, tokenOffset)) / units;
    } else {
      offsetMs = 0;
    }

    return (startMs + offsetMs) / 1000;
  }

  function deterministicCandidatePieces(replacement, pieceIndex) {
    var span = replacement.tokenSpan || 1;
    var candidates = replacement.rule.candidates.map(function candidatePiece(candidate) {
      var pieces = candidate.split(/\s+/);

      return pieces.length === span ? pieces[pieceIndex] : candidate;
    });
    var pieces = replacement.word.split(/\s+/);

    return Array.from(new Set(candidates.concat(pieces[pieceIndex] || replacement.word))).filter(Boolean);
  }

  function isAmbiguousRule(rule) {
    return rule.candidates.length > 1;
  }

  function deterministicTokenMap(replacements) {
    var byTokenIndex = new Map();

    replacements.forEach(function indexReplacement(replacement) {
      var span = replacement.tokenSpan || 1;
      var pieces = replacement.word.split(/\s+/);
      var index;

      for (index = 0; index < span; index += 1) {
        byTokenIndex.set(replacement.tokenIndex + index, {
          word: pieces[index] || replacement.word,
          candidates: deterministicCandidatePieces(replacement, index),
          ambiguous: isAmbiguousRule(replacement.rule),
          replacement: replacement
        });
      }
    });

    return byTokenIndex;
  }

  function contextForToken(visibleEvents, position, targetTokenIndex, firstEventTokenIndex, deterministicByTokenIndex, contextBefore, contextAfter) {
    var relativeTokenIndex = 0;
    var currentContext = visibleEvents[position].replace(CENSORED_TOKEN_REGEX, function replaceOtherToken() {
      var absoluteTokenIndex = firstEventTokenIndex + relativeTokenIndex;
      var deterministic;

      relativeTokenIndex += 1;

      if (absoluteTokenIndex === targetTokenIndex) {
        return rules.CENSORED_TOKEN;
      }

      deterministic = deterministicByTokenIndex.get(absoluteTokenIndex);
      return deterministic && deterministic.word ? deterministic.word : "…";
    });

    var start = Math.max(0, position - contextBefore);
    var end = Math.min(visibleEvents.length - 1, position + contextAfter);
    var parts = [];
    var index;

    for (index = start; index <= end; index += 1) {
      if (index === position) {
        parts.push(currentContext);
      } else {
        parts.push(visibleEvents[index].replace(CENSORED_TOKEN_REGEX, "…"));
      }
    }

    return parts.join(" ").trim();
  }

  function collectCensoredTokens(payload, deterministicByTokenIndex, options, eventTexts, nextEventStarts) {
    var tokenIndex = 0;
    var tokens = [];
    var spoken = [];
    var visibleEvents = [];
    var positionByEventIndex = new Map();
    var noRules = new Map();

    payload.events.forEach(function collectVisibleEvent(event, eventIndex) {
      if (!event || !Array.isArray(event.segs)) {
        return;
      }
      var text = eventTexts[eventIndex];
      if (!text.trim()) {
        return;
      }
      positionByEventIndex.set(eventIndex, visibleEvents.length);
      visibleEvents.push(text);
    });

    payload.events.forEach(function collectEventTokens(event, eventIndex) {
      if (!event || !Array.isArray(event.segs)) {
        return;
      }

      var eventText = eventTexts[eventIndex];
      var blankCount = countCensoredTokens(eventText);
      var hasSiblingTokens = deterministicByTokenIndex.size && blankCount > 1;
      var parts = blankCount && event.segs.length > 1
        ? replaceSegmentTokens(event.segs.map(segmentText), null, eventText) : null;
      var cursor = 0;
      var firstEventTokenIndex = tokenIndex;
      var eventTokenIndex = 0;
      var contextBefore = options && options.contextBefore != null ? options.contextBefore : 1;
      var contextAfter = options && options.contextAfter != null ? options.contextAfter : 0;
      var position = positionByEventIndex.get(eventIndex);

      event.segs.forEach(function collectSegmentTokens(seg, segIndex) {
        if (!seg || typeof seg.utf8 !== "string") {
          return;
        }

        var text = parts ? parts[segIndex] : seg.utf8;
        var segmentStart = cursor;
        cursor += text.length;
        text.replace(SPOKEN_PIECE_REGEX, function collectSpoken(piece, offset) {
          spoken.push({
            word: piece,
            censored: CENSORED_TOKEN_EXACT_REGEX.test(piece),
            time: tokenTimeSeconds(payload, event, eventIndex, seg, segmentStart + offset, eventText, nextEventStarts)
          });
          return piece;
        });
        text.replace(CENSORED_TOKEN_REGEX, function collectToken(match, offset) {
          var deterministic = deterministicByTokenIndex.get(tokenIndex);

          tokens.push({
            tokenIndex: tokenIndex,
            eventTokenIndex: eventTokenIndex,
            eventIndex: eventIndex,
            timeSeconds: tokenTimeSeconds(payload, event, eventIndex, seg, segmentStart + offset, eventText, nextEventStarts),
            context: contextForToken(visibleEvents, position, tokenIndex, firstEventTokenIndex, deterministicByTokenIndex, contextBefore, contextAfter),
            rawContext: hasSiblingTokens
              ? contextForToken(visibleEvents, position, tokenIndex, firstEventTokenIndex, noRules, contextBefore, contextAfter)
              : undefined,
            deterministicWord: deterministic ? deterministic.word : "",
            deterministicCandidates: deterministic ? deterministic.candidates : [],
            deterministicAmbiguous: deterministic ? deterministic.ambiguous : false,
            deterministicRuleTemplate: deterministic ? deterministic.replacement.rule.template : "",
            deterministicRuleId: deterministic
              ? deterministic.replacement.rule.groupId + ":" + deterministic.replacement.rule.priority
              : "",
            deterministicTier: deterministic ? deterministic.replacement.tier : "",
            candidates: deterministic && deterministic.candidates.length
              ? deterministic.candidates
              : rules.ALLOWED_WORDS
          });
          tokenIndex += 1;
          eventTokenIndex += 1;
          return rules.CENSORED_TOKEN;
        });
      });
    });

    addSpokenContext(tokens, spoken);
    return tokens;
  }

  function addSpokenContext(tokens, spoken) {
    if (!tokens.length) return;
    // Overlapping cues can go backwards in time. Prefix maxima let us skip
    // only words known to be too old, without reordering the transcript.
    var latest = new Float64Array(spoken.length);
    var slots = [];
    var maxTime = -Infinity;
    spoken.forEach(function indexWord(piece, index) {
      if (piece.time > maxTime) maxTime = piece.time;
      latest[index] = maxTime;
      if (piece.censored) {
        var token = tokens[slots.length];
        piece.tokenIndex = token && token.tokenIndex;
        slots.push(index);
      }
    });

    tokens.forEach(function addContext(token, index) {
      token.precedingWords = [];
      token.nextWord = "";
      var slot = slots[index];
      if (slot === undefined) return;
      var start = token.timeSeconds - PRECEDING_SECONDS;
      var low = 0, high = slot;
      while (low < high) {
        var mid = (low + high) >>> 1;
        if (latest[mid] < start) low = mid + 1;
        else high = mid;
      }
      // Earlier blanks keep their token index so the scorer can insert its own decisions.
      for (var i = low; i < slot; i += 1) {
        var piece = spoken[i];
        if (piece.time >= start) token.precedingWords.push(piece.censored
          ? { tokenIndex: piece.tokenIndex, time: piece.time }
          : { word: piece.word, time: piece.time });
      }
      for (var j = slot + 1; j < spoken.length; j += 1) {
        var next = spoken[j];
        if (next.censored) break;
        if (next.word.charAt(0) === "[") continue;
        if (next.time <= token.timeSeconds + NEXT_WORD_SECONDS) token.nextWord = next.word;
        break;
      }
    });
  }

  function collectCaptionTimeline(payload, eventTexts, nextEventStarts) {
    var tokenIndex = 0;
    var events = [];

    payload.events.forEach(function collectEvent(event, eventIndex) {
      if (!event || !Array.isArray(event.segs)) return;

      var text = eventTexts[eventIndex];
      var tokenCount = countCensoredTokens(text);
      var startTime = (typeof event.tStartMs === "number" ? event.tStartMs : 0) / 1000;

      if (text.trim()) {
        events.push({
          eventIndex: eventIndex,
          startTime: startTime,
          endTime: startTime + eventDurationMs(payload, event, eventIndex, nextEventStarts) / 1000,
          text: text,
          firstTokenIndex: tokenIndex,
          tokenCount: tokenCount
        });
      }
      tokenIndex += tokenCount;
    });

    events.forEach(function fillMissingEndTime(event, index) {
      if (event.endTime <= event.startTime) {
        event.endTime = events[index + 1] && events[index + 1].startTime > event.startTime
          ? events[index + 1].startTime
          : event.startTime + 5;
      }
    });
    return events;
  }

  function deterministicAnalysis(payload, body, useDeterministic) {
    var deterministic = useDeterministic;
    var eventTexts;
    var result;

    if (typeof body === "string" &&
        deterministicAnalysisCache &&
        deterministicAnalysisCache.body === body &&
        deterministicAnalysisCache.deterministic === deterministic) {
      return deterministicAnalysisCache;
    }

    eventTexts = payload.events.map(function mapEventText(event) {
      return event && Array.isArray(event.segs) ? getEventText(event) : "";
    });
    result = deterministic ? rules.applyDeterministicRules(eventTexts.join(" ")) : { replacements: [] };

    if (typeof body === "string") {
      deterministicAnalysisCache = {
        body: body,
        deterministic: deterministic,
        eventTexts: eventTexts,
        result: result
      };
      return deterministicAnalysisCache;
    }

    return {
      eventTexts: eventTexts,
      result: result
    };
  }

  function patchTimedTextJsonWithOverrides(payload, overrides, useDeterministic, body, resolveAmbiguous, preferDeterministic) {
    if (!payload || !Array.isArray(payload.events)) {
      return {
        payload: payload,
        patchCount: 0
      };
    }

    var analysis = deterministicAnalysis(payload, body, useDeterministic);
    var eventTexts = analysis.eventTexts;
    var result = analysis.result;
    var replacementByTokenIndex = new Map();
    var tokenOffset = 0;

    function mapReplacement(replacement) {
      var words = replacement.word.split(/\s+/);
      for (var index = 0; index < (replacement.tokenSpan || 1); index += 1) {
        replacementByTokenIndex.set(replacement.tokenIndex + index, words[index] || "");
      }
    }

    function mapDeterministicReplacements() {
      result.replacements.forEach(function mapDeterministicReplacement(replacement) {
        if (resolveAmbiguous !== false || !isAmbiguousRule(replacement.rule)) mapReplacement(replacement);
      });
    }

    if (!preferDeterministic) mapDeterministicReplacements();
    (overrides || []).forEach(function mapOverride(override) {
      if (override && typeof override.tokenIndex === "number" && override.word) mapReplacement(override);
    });
    if (preferDeterministic) mapDeterministicReplacements();

    if (!replacementByTokenIndex.size) return { payload: payload, patchCount: 0 };

    payload.events.forEach(function patchEvent(event, eventIndex) {
      if (!event || !Array.isArray(event.segs)) {
        return;
      }

      var eventText = eventTexts[eventIndex];
      var eventTokenCount = countCensoredTokens(eventText);

      if (!eventTokenCount) {
        return;
      }

      var parts = replaceSegmentTokens(event.segs.map(segmentText), function replacementAt(index) {
        return replacementByTokenIndex.get(tokenOffset + index);
      }, eventText);
      event.segs.forEach(function patch(seg, index) {
        if (seg && typeof seg.utf8 === "string") seg.utf8 = parts[index];
      });
      tokenOffset += eventTokenCount;
    });

    return {
      payload: payload,
      patchCount: replacementByTokenIndex.size
    };
  }

  function patchTimedTextBodyWithOverrides(body, overrides, useDeterministic, resolveAmbiguous, preferDeterministic) {
    if (useDeterministic === false && !(overrides && overrides.length)) return body;
    try {
      var result = patchTimedTextJsonWithOverrides(
        JSON.parse(body), overrides, useDeterministic !== false, body, resolveAmbiguous, preferDeterministic
      );
      return result.patchCount > 0 ? JSON.stringify(result.payload) : body;
    } catch (error) {
      return body;
    }
  }

  function collectTimedTextData(body, useDeterministic, options) {
    try {
      var payload = JSON.parse(body);
      var parsed = Array.isArray(payload.events) && payload.events.length > 0;
      var analysis = deterministicAnalysis(payload, body, useDeterministic !== false);
      var eventTexts = analysis.eventTexts;
      var result = analysis.result;
      var nextEventStarts = [];
      var nextStartMs;
      var eventIndex;

      for (eventIndex = payload.events.length - 1; eventIndex >= 0; eventIndex -= 1) {
        var timelineEvent = payload.events[eventIndex];
        var startMs = timelineEvent && timelineEvent.tStartMs;

        nextEventStarts[eventIndex] = nextStartMs;
        if (typeof startMs === "number" && (nextStartMs === undefined || startMs < nextStartMs)) {
          nextStartMs = startMs;
        }
      }

      return {
        parsed: parsed,
        tokens: parsed ? collectCensoredTokens(
          payload,
          deterministicTokenMap(result.decisions || result.replacements),
          options,
          eventTexts,
          nextEventStarts
        ) : [],
        timeline: parsed ? collectCaptionTimeline(payload, eventTexts, nextEventStarts) : []
      };
    } catch (error) {
      return { parsed: false, tokens: [], timeline: [] };
    }
  }

  function collectTimedTextTokens(body, useDeterministic, options) {
    return collectTimedTextData(body, useDeterministic, options).tokens;
  }

  var exports = Object.freeze({
    getEventText: getEventText,
    countCensoredTokens: countCensoredTokens,
    replaceSegmentTokens: replaceSegmentTokens,
    patchTimedTextBodyWithOverrides: patchTimedTextBodyWithOverrides,
    collectTimedTextData: collectTimedTextData,
    collectTimedTextTokens: collectTimedTextTokens
  });

  root.UncensoredTimedText = exports;
  if (typeof module === "object" && module.exports) {
    module.exports = exports;
  }
})();
