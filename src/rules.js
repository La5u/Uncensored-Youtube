(function buildRules() {
  "use strict";
  var root = typeof globalThis !== "undefined" ? globalThis : this;

  var compiler = root.UncensoredRuleCompiler ||
    (typeof require === "function" ? require("./rules-compiler") : null);
  var data = root.UncensoredRuleData ||
    (typeof require === "function" ? require("./rules-data") : null);

  if (!compiler || !data) {
    throw new Error("Rule compiler and data must load before rules.js");
  }

  var CENSORED_TOKEN = "[__]";
  var CENSORED_TOKEN_REGEX = /\[\s*__\s*\]/gu;
  var WILDCARD_TOKEN = "*";
  var WILDCARD_REGEX = "(?:(?!\\[__\\])\\S)+";
  var RULE_WORD_REGEX = /[*]|\[\s*__\s*\]|[\p{L}\p{N}_']+/gu;
  // `<name>` in a rule template matches one word from data.WORD_CLASSES[name].
  var WORD_CLASS_REGEX = /<([a-z-]+)>/g;
  var WORD_CLASSES = new Map(Object.entries(data.WORD_CLASSES || {}).map(function classSet(entry) {
    return [entry[0], new Set(entry[1].map(function lower(word) { return word.toLowerCase(); }))];
  }));
  var SENTENCE_END_REGEX = /[.!?]/;
  var QUESTION_PHRASE_REGEX = /(?:whatever|what|how|why|where|who|when)\s+the\s*$/i;
  var PRONOUN_START_REGEX = /^\s*(?:I|you|he|she|they|we|it)\b/;
  var GO_TO_PREFIX_REGEX = /\b(?:go|going|went|gone)\s+to\s*$/i;
  var COMMON_SENTENCE_STARTS = Object.freeze(new Set([
    "a", "an", "and", "are", "as", "at", "be", "because", "but", "by",
    "can", "could", "did", "do", "does", "for", "from", "had", "has",
    "have", "he", "her", "here", "how", "if", "in", "is", "it", "its",
    "may", "might", "my", "no", "not", "of", "oh", "on", "or", "our",
    "she", "should", "so", "that", "the", "their", "then", "there",
    "these", "they", "this", "those", "to", "trying", "was", "we", "were", "what",
    "when", "where", "which", "who", "why", "will", "with", "would", "yes",
    "you", "your"
  ]));
  var ALLOWED_WORDS = data.ALLOWED_WORDS;
  var RULE_WORDS = data.RULE_WORDS;
  var RULE_WORD_SET = new Set(RULE_WORDS);

  function allowedRule(rule) {
    var candidates = rule.candidates.filter(function allowedCandidate(candidate) {
      return candidate.split(/\s+/u).every(function allowedWord(word) {
        return RULE_WORD_SET.has(word);
      });
    });

    if (candidates.length === rule.candidates.length) return rule;
    return Object.freeze({
      template: rule.template,
      candidates: Object.freeze(candidates),
      priority: rule.priority,
      groupId: rule.groupId
    });
  }

  var SPECIFIC_GROUPS = data.RULE_GROUPS.exact.concat(data.RULE_GROUPS.productive);
  var LOW_CONFIDENCE_GROUPS = data.RULE_GROUPS.lowConfidence;
  var DETERMINISTIC_RULES = Object.freeze(compiler.compileGroups(
    SPECIFIC_GROUPS.concat(LOW_CONFIDENCE_GROUPS, data.RULE_GROUPS.fallback)
  ));
  function firstRuleIndex(groupPrefix) {
    var index = DETERMINISTIC_RULES.findIndex(function startsWithGroup(rule) {
      return rule.groupId.indexOf(groupPrefix) === 0;
    });
    return index < 0 ? DETERMINISTIC_RULES.length : index;
  }
  var EXACT_RULE_COUNT = firstRuleIndex("productive/");
  var SPECIFIC_RULE_COUNT = firstRuleIndex("low-confidence/");
  var FALLBACK_RULE_START = firstRuleIndex("fallback/");
  var openEndedPrefixes = DETERMINISTIC_RULES.filter(function openEndedRule(candidate) {
    return /\[__\]\s$/.test(candidate.template);
  }).map(function openEndedPrefix(candidate) {
    return candidate.template.replace(/\[__\]\s$/, "").trim();
  });
  var CONTINUING_PREFIXES = Object.freeze(Array.from(new Set(data.CONTINUING_PREFIX_SETS.reduce(
    function appendContinuingSet(prefixes, values) {
      return prefixes.concat(values);
    },
    openEndedPrefixes
  ).filter(Boolean))));
  var CONTINUING_PREFIX_REGEX = new RegExp(
    "(^|[^\\p{L}\\p{N}_'’])(?:" + compiler.regexAlternatives(CONTINUING_PREFIXES) + ")\\s*$",
    "iu"
  );
  // The other suffix checks need at most "whatever the", "going to" or one blank.
  // Spaces in a prefix match arbitrary whitespace. Count only non-space units
  // and retain a full Unicode character for the leading boundary.
  var PREFIX_LIMIT = CONTINUING_PREFIXES.reduce(function longestPrefix(length, prefix) {
    return Math.max(length, prefix.length);
  }, "whatever the".length) + 2;

  function beforeTokenText(text, end) {
    var start = end;
    var remaining = PREFIX_LIMIT;
    while (start && remaining) {
      start -= 1;
      if (!/\s/.test(text.charAt(start))) remaining -= 1;
    }
    return text.slice(start, end);
  }

  function capitalizeWord(word) {
    return word.charAt(0).toUpperCase() + word.slice(1);
  }

  function shouldCapitalizeReplacement(beforeMatch) {
    return /[.!?]\s*$/.test(beforeMatch);
  }

  function nextTextStartsSentence(afterToken) {
    var match = /^\s*["'(\[]*([A-Za-z]+)\b/.exec(afterToken);
    var word;

    if (!match) return false;
    word = match[1];
    return COMMON_SENTENCE_STARTS.has(word.toLowerCase()) &&
      (/^[A-Z][a-z]+$/.test(word) ||
        (/^[A-Z]{2,}$/.test(word) && /^\s+[a-z]/.test(afterToken.slice(match[0].length))));
  }

  function nextTextIsTitleCased(afterToken) {
    return /^\s*["'(\[]*(?:I\b|[A-Z][a-z]|[A-Z]{2,}\s+[a-z])/.test(afterToken);
  }

  function isUppercaseContext(matchedText) {
    var letters = matchedText
      .replace(CENSORED_TOKEN_REGEX, "")
      .replace(/[^A-Za-z]/g, "");

    return letters.length > 1 && letters === letters.toUpperCase();
  }

  function previousWordIsUppercase(text, fallback) {
    var words = String(text || "").match(/[A-Za-z]+(?:['’][A-Za-z]+)*/g) || [];
    var letters;

    do {
      letters = (words.pop() || "").replace(/[^A-Za-z]/g, "");
    } while (letters.length === 1 && words.length);

    return letters.length > 1 ? letters === letters.toUpperCase() : Boolean(fallback);
  }

  function formatWordCase(word, context) {
    var tokenIndex = String(context || "").search(CENSORED_TOKEN_REGEX);
    var beforeToken = tokenIndex < 0 ? context : String(context).slice(0, tokenIndex);

    return previousWordIsUppercase(beforeToken) ? String(word).toUpperCase() : word;
  }

  function punctuationAfterToken(matchedText) {
    CENSORED_TOKEN_REGEX.lastIndex = 0;
    var match;
    var punctuation = "";

    while ((match = CENSORED_TOKEN_REGEX.exec(matchedText)) !== null) {
      punctuation = matchedText.charAt(match.index + match[0].length);
    }

    return SENTENCE_END_REGEX.test(punctuation) ? punctuation : "";
  }

  function formatReplacement(word, beforeToken, afterToken, matchedText, previousUppercase) {
    var questionPhraseBeforeToken = QUESTION_PHRASE_REGEX.test(beforeToken);
    var pronounAfterToken = PRONOUN_START_REGEX.test(afterToken);
    var primary = (previousUppercase || isUppercaseContext(matchedText))
      ? word.toUpperCase()
      : shouldCapitalizeReplacement(beforeToken)
        ? capitalizeWord(word)
        : word;
    // "I" is inherently capitalized, but after a filled exclamation it still
    // reliably begins the next clause and needs display punctuation.

    if (!/[.!?]$/.test(primary)) {
      var newCaptionAfter = /^\s*>>/.test(afterToken) ||
        nextTextStartsSentence(afterToken) || /^\s*I\b/.test(afterToken) ||
        nextTextIsTitleCased(afterToken);
      primary += punctuationAfterToken(matchedText) ||
        (newCaptionAfter && !/^\s*["'(\[]*(?:hell|christ|god)\b/i.test(afterToken) &&
          !phraseContinuesAfterToken(beforeToken) &&
          !(questionPhraseBeforeToken && pronounAfterToken) ? "." : "");
    }

    return primary;
  }

  function compileRule(rule, index) {
    var startsSentence = /^\^/.test(rule.template);
    var endsWithSpace = /\s$/.test(rule.template);
    var endsSentence = /\$$/.test(rule.template);
    var template = rule.template;
    if (startsSentence) template = template.slice(1);
    if (endsSentence) template = template.slice(0, -1);
    var startsWithPunctuation = /^[.!?]/.test(template);
    if (endsWithSpace) template = template.replace(/\s+$/, "");
    var blankAt = template.indexOf(CENSORED_TOKEN);
    var escaped = (compiler.regexLiteral(template.slice(0, blankAt), true) +
      compiler.regexLiteral(template.slice(blankAt)))
      .replace(/\\\[__\\\]/g, "\\[__\\]")
      .replace(/\\\*/g, WILDCARD_REGEX)
      .replace(WORD_CLASS_REGEX, "(" + WILDCARD_REGEX + ")");
    var suffix = endsSentence
      ? "(?=[^\\p{L}\\p{N}_'’]*$)"
      : endsWithSpace ? "(?=\\s|$)" : "(?=$|[^\\p{L}\\p{N}_'’])";

    return {
      index: index,
      rule: rule,
      classSlots: wordClassSlots(template),
      regex: new RegExp((startsSentence ? "(^)" : startsWithPunctuation ? "()" : "(^|[^\\p{L}\\p{N}_'’])") +
        "(" + escaped + ")" +
        suffix, "giu")
    };
  }

  // `<name>` tokens become capture groups 3, 4, ... after the prefix and full-match groups.
  function wordClassSlots(template) {
    var slots = (template.match(WORD_CLASS_REGEX) || []).map(function slot(token, index) {
      var name = token.slice(1, -1);
      if (!WORD_CLASSES.has(name)) throw new Error("Unknown word class " + token + " in " + template);
      return { group: index + 3, words: WORD_CLASSES.get(name) };
    });
    return slots.length ? slots : null;
  }

  // A class slot must hold exactly one lexical word; "3-D" or "x-ray" fail closed.
  function matchesWordClasses(slots, match) {
    return slots.every(function member(slot) {
      var words = ruleWords(match[slot.group]);
      return words.length === 1 && slot.words.has(words[0]);
    });
  }

  var RULE_ENTRIES = DETERMINISTIC_RULES.map(function createRuleEntry(rule, index) {
    return {
      index: index,
      rule: rule,
      regex: null
    };
  });
  var RULE_ENTRIES_BY_TEMPLATE = new Map(RULE_ENTRIES.map(function indexRule(entry) {
    return [entry.rule.template, entry];
  }));

  function ensureCompiled(entry) {
    if (!entry.regex) {
      var compiled = compileRule(entry.rule, entry.index);
      entry.regex = compiled.regex;
      entry.classSlots = compiled.classSlots;
    }
    return entry;
  }

  function compileExpressionRule(compiledPattern, index) {
    return {
      index: index,
      rule: compiledPattern.rule,
      regex: new RegExp("(^|[^\\p{L}\\p{N}_'’])(" + compiledPattern.phrase +
        ")(?=$|[^\\p{L}\\p{N}_'’])", "giu")
    };
  }

  // Reusable grammatical slots run after contextual expressions but before
  // broad fallbacks.
  var ROLE_FRAME_PATTERNS = data.RULE_GROUPS.frames.reduce(function collectRoleFrames(patterns, ruleGroup) {
    return patterns.concat(ruleGroup.patterns.map(function prioritizedFrame(patternValue, patternIndex) {
      return compiler.compileFramePattern(
        patternValue,
        ruleGroup.id === "frames/single-intensifier-suffixes"
          ? 5000 * 1000000000 + 31 * 1000000 - 1
          : ruleGroup.priority * 1000000000 + patternIndex * 1000000,
        ruleGroup.id
      );
    }));
  }, []);
  var COMPILED_FRAMES = ROLE_FRAME_PATTERNS.map(function allowedRoleFrame(compiled) {
    var rule = allowedRule(compiled.rule);

    return { rule: rule, phrase: compiled.phrase };
  }).map(function compileRoleFrame(patternValue, index) {
    return compileExpressionRule(patternValue, RULE_ENTRIES.length + index);
  });
  var COMPILED_ROLE_FRAMES = Object.freeze(COMPILED_FRAMES.filter(function roleFrame(compiled) {
    return compiled.rule.groupId !== "frames/single-intensifier-suffixes";
  }));
  var COMPILED_FALLBACK_FRAMES = Object.freeze(COMPILED_FRAMES.filter(function fallbackFrame(compiled) {
    return compiled.rule.groupId === "frames/single-intensifier-suffixes";
  }));

  function trieNode() {
    return {
      children: new Map(),
      rules: []
    };
  }

  function ruleWords(text) {
    return normalizeCensoredTokens(text).toLowerCase().replace(/\u2019/g, "'").match(RULE_WORD_REGEX) || [];
  }

  function ruleWordSpans(text) {
    // Find offsets before folding case or collapsing blanks. Both can
    // change the length of the string used to slice rule windows.
    var normalized = text.replace(/\u2019/g, "'");
    var words = [];
    var spans = [];
    var matcher = RULE_WORD_REGEX;
    var match;

    while ((match = matcher.exec(normalized)) !== null) {
      words.push(match[0].startsWith("[") ? CENSORED_TOKEN : match[0].toLowerCase());
      spans.push({ start: match.index, end: match.index + match[0].length });
    }

    return { words: words, spans: spans, text: normalized };
  }

  function buildRuleTrie(compiledRules) {
    var rootNode = trieNode();

    compiledRules.forEach(function addRule(compiled) {
      var words = ruleWords(compiled.rule.template.replace(WORD_CLASS_REGEX, WILDCARD_TOKEN));
      var node = rootNode;

      words.forEach(function addWord(word) {
        if (!node.children.has(word)) {
          node.children.set(word, trieNode());
        }
        node = node.children.get(word);
      });
      node.rules.push(compiled);
    });

    return rootNode;
  }

  var RULE_TRIE = buildRuleTrie(RULE_ENTRIES);
  var MAX_RULE_WORDS = DETERMINISTIC_RULES.reduce(function longestRule(length, rule) {
    return Math.max(length, ruleWords(rule.template.replace(WORD_CLASS_REGEX, WILDCARD_TOKEN)).length);
  }, 0);

  function candidateRuleData(text) {
    var wordData = ruleWordSpans(text);
    var words = wordData.words;
    var spans = wordData.spans;
    var selected = new Map();
    var ranges = new Map();
    var starts = new Set();
    var startIndex;

    words.forEach(function collectBlankStarts(word, wordIndex) {
      if (word !== CENSORED_TOKEN) return;
      for (startIndex = Math.max(0, wordIndex - MAX_RULE_WORDS + 1);
        startIndex <= wordIndex; startIndex += 1) {
        starts.add(startIndex);
      }
    });

    starts.forEach(function scanCandidateStart(startIndex) {
      (function walkRulePath(node, wordIndex) {
        var exact;
        var wildcard;
        var end;

        if (wordIndex > startIndex) {
          node.rules.forEach(function rememberRule(compiled) {
            selected.set(compiled.index, compiled);
            if (!ranges.has(compiled.index)) ranges.set(compiled.index, []);
            ranges.get(compiled.index).push({
              start: spans[startIndex].start,
              end: spans[wordIndex - 1].end
            });
          });
        }

        if (wordIndex >= words.length) {
          return;
        }

        exact = node.children.get(words[wordIndex]);
        wildcard = node.children.get(WILDCARD_TOKEN);
        if (exact) walkRulePath(exact, wordIndex + 1);
        if (wildcard && wildcard !== exact) {
          // The regex wildcard takes a whole non-space chunk, so "3-D" may span several words.
          for (end = wordIndex; end < words.length && words[end] !== CENSORED_TOKEN; end += 1) {
            walkRulePath(wildcard, end + 1);
            if (end + 1 >= words.length || /\s/.test(wordData.text.slice(spans[end].end, spans[end + 1].start))) break;
          }
        }
      })(RULE_TRIE, startIndex);
    });

    return {
      rules: Array.from(selected.values()).sort(function sortByRuleOrder(left, right) {
        return left.index - right.index;
      }).map(ensureCompiled),
      ranges: ranges
    };
  }

  function orderCandidateRules(candidates) {
    var lowConfidenceOffset = candidates.findIndex(function isLowConfidence(compiled) {
      return compiled.index >= SPECIFIC_RULE_COUNT;
    });
    var fallbackOffset = candidates.findIndex(function isFallback(compiled) {
      return compiled.index >= FALLBACK_RULE_START;
    });

    lowConfidenceOffset = lowConfidenceOffset < 0 ? candidates.length : lowConfidenceOffset;
    fallbackOffset = fallbackOffset < 0 ? candidates.length : fallbackOffset;
    // Narrow rare-word phrases must beat broad grammatical frames.
    var fallbackCandidates = candidates.slice(fallbackOffset).concat(COMPILED_FALLBACK_FRAMES);
    fallbackCandidates.sort(function fallbackPriority(left, right) {
      return left.rule.priority - right.rule.priority || left.index - right.index;
    });
    return candidates.slice(0, lowConfidenceOffset)
      .concat(
        candidates.slice(lowConfidenceOffset, fallbackOffset),
        COMPILED_ROLE_FRAMES,
        fallbackCandidates
      );
  }

  function tierForRule(compiled) {
    if (compiled.index < EXACT_RULE_COUNT) return "exact";
    if (compiled.index < SPECIFIC_RULE_COUNT) return "productive";
    if (compiled.index < FALLBACK_RULE_START) return "low";
    if (compiled.index < RULE_ENTRIES.length) return "fallback";
    return "frame";
  }

  function candidateDecision(rule, policy) {
    var prior;

    if (!rule.candidates.length) return null;
    if (rule.candidates.length === 1) {
      return { word: rule.candidates[0], score: 1, margin: 1, support: 0, source: "rule" };
    }
    if (policy === "first") {
      return { word: rule.candidates[0], score: 0, margin: 0, support: 0, source: "first" };
    }
    if (policy === "abstain") return null;

    prior = data.CANDIDATE_PRIORS[rule.template];
    if (!prior || rule.candidates.indexOf(prior[0]) === -1) return null;

    return {
      word: prior[0],
      score: prior[1],
      margin: prior[2],
      support: prior[3],
      source: "paired"
    };
  }

  // Blanks listed in `kept` (by order in the match) stay out of the filled range.
  function findTokenRange(value, kept) {
    CENSORED_TOKEN_REGEX.lastIndex = 0;
    var match;
    var firstMatch = null;
    var end = 0;
    var count = 0;
    var ordinal = 0;

    while ((match = CENSORED_TOKEN_REGEX.exec(value)) !== null) {
      ordinal += 1;
      if (kept && kept.indexOf(ordinal - 1) !== -1) continue;
      if (!firstMatch) {
        firstMatch = match;
      }

      end = match.index + match[0].length;
      count += 1;
    }

    if (!firstMatch) {
      return null;
    }

    return {
      start: firstMatch.index,
      end: end,
      count: count
    };
  }

  function indexTokens(text) {
    var positions = [];
    var byStart = new Map();
    var previousEnd = 0;
    var uppercase = false;
    var match;

    // Use display offsets, not trie spans (lowercasing can expand Unicode).
    // A blank separates words, but does not reset case across lone letters.
    CENSORED_TOKEN_REGEX.lastIndex = 0;
    while ((match = CENSORED_TOKEN_REGEX.exec(text)) !== null) {
      uppercase = previousWordIsUppercase(text.slice(previousEnd, match.index), uppercase);
      byStart.set(match.index, positions.length);
      positions.push({
        start: match.index, end: CENSORED_TOKEN_REGEX.lastIndex,
        uppercase: uppercase, occupied: null, traced: false
      });
      previousEnd = CENSORED_TOKEN_REGEX.lastIndex;
    }
    return { positions: positions, byStart: byStart };
  }

  function normalizeCensoredTokens(text) {
    if (typeof text !== "string") {
      return text;
    }

    return text.replace(/\u00a0/g, " ").replace(CENSORED_TOKEN_REGEX, CENSORED_TOKEN);
  }

  function ignoreNonSpeechLabels(text) {
    // Blanks are already normalized. Strip unmatched opening brackets too,
    // or removing [Music] from [[Music] __] creates a new, misnumbered blank.
    return text.replace(/\[(?!__\])(?:[^\[\]\n]*\])?/g, " ");
  }

  function phraseContinuesAfterToken(beforeToken) {
    return CONTINUING_PREFIX_REGEX.test(beforeToken);
  }

  function exactContinuationRanges(text) {
    var candidates = candidateRuleData(text);
    var byStart = new Map();
    var tokens = new RegExp(CENSORED_TOKEN_REGEX);

    candidates.rules.forEach(function indexRule(compiled) {
      if (compiled.index >= EXACT_RULE_COUNT) return;
      candidates.ranges.get(compiled.index).forEach(function indexRange(range) {
        // The range must extend strictly past the blank. Check the original
        // text because a lexical range may be approximate.
        var source = text.slice(range.start, range.end - 1);
        var token;
        while ((token = tokens.exec(source)) !== null) {
          var start = range.start + token.index;
          if (!byStart.has(start)) byStart.set(start, []);
          byStart.get(start).push({ range: range, regex: compiled.regex });
        }
      });
    });
    return byStart;
  }

  function exactRuleContinuesAfterToken(text, tokenStart, tokenEnd, ranges) {
    return ranges && ranges.some(function checkRange(candidate) {
      var windowStart = Math.max(0, candidate.range.start - 32);
      var source = text.slice(windowStart, candidate.range.end + 32);
      var match;

      candidate.regex.lastIndex = 0;
      while ((match = candidate.regex.exec(source)) !== null) {
        var matchStart = windowStart + match.index + match[1].length;
        if (matchStart <= tokenStart && matchStart + match[2].length > tokenEnd) return true;
      }
      return false;
    });
  }

  function insertVirtualSentencePunctuation(text) {
    var continuations;

    return text.replace(CENSORED_TOKEN_REGEX, function punctuateToken(token, offset) {
      var afterToken = text.slice(offset + token.length);

      if (!/^\s*>>/.test(afterToken) &&
          (!nextTextIsTitleCased(afterToken) || /^\s*(?:hell|christ|god)\b/i.test(afterToken))) {
        return token;
      }

      var beforeToken = beforeTokenText(text, offset);
      if (QUESTION_PHRASE_REGEX.test(beforeToken) && PRONOUN_START_REGEX.test(afterToken)) {
        return token;
      }

      // A title-cased destination is not a new caption after an intensifier.
      if (GO_TO_PREFIX_REGEX.test(beforeToken)) {
        return token;
      }

      if (phraseContinuesAfterToken(beforeToken)) {
        return token;
      }

      continuations = continuations || exactContinuationRanges(text);
      return exactRuleContinuesAfterToken(text, offset, offset + token.length, continuations.get(offset))
        ? token : token + ".";
    });
  }

  function isAdjacentToCensoredToken(beforeToken, afterToken) {
    return /\[\s*__\s*\]\s*$/.test(beforeToken) || /^\s*\[\s*__\s*\]/.test(afterToken);
  }

  function applyDeterministicRules(text, options) {
    var normalizedText = insertVirtualSentencePunctuation(ignoreNonSpeechLabels(normalizeCensoredTokens(text)));
    var policy = options && options.ambiguous || "score";
    var tracing = Boolean(options && options.trace);
    var traceSlots = tracing ? new Map() : null;
    var tokens = indexTokens(normalizedText);

    function resultWithTrace(result) {
      if (tracing) {
        tokens.positions.forEach(function addUnmatched(token, tokenIndex) {
          if (token.traced) return;
          traceSlots.set(token.start + ":" + token.end, {
            tokenIndex: tokenIndex, tokenSpan: 1, textStart: token.start,
            textEnd: token.end, winner: null, alternatives: []
          });
        });
        result.trace = Array.from(traceSlots.values()).sort(function byPosition(a, b) {
          return a.textStart - b.textStart;
        });
      }
      return result;
    }

    if (normalizedText.indexOf(CENSORED_TOKEN) === -1) {
      return resultWithTrace({ text: text, replacements: [], decisions: [] });
    }

    var replacements = [];
    var decisions = [];

    var candidateData = candidateRuleData(normalizedText);

    orderCandidateRules(candidateData.rules).forEach(function applyRule(compiled) {
      if (options && options.disabledRuleTemplate === compiled.rule.template) return;
      if (options && options.disabledRuleTemplates &&
          options.disabledRuleTemplates.indexOf(compiled.rule.template) !== -1) return;
      var ranges = candidateData.ranges.get(compiled.index);
      var startsSentence = /^\^/.test(compiled.rule.template);
      var startsWithBlank = startsSentence && compiled.rule.template.startsWith("^[__]") && !compiled.rule.kept;
      var endsSentence = /\$$/.test(compiled.rule.template);
      var fullScan = !ranges;
      var seenMatches = new Set();
      var matchCount = 0;

      function scanMatches(source, windowStart, range, scanAll) {
        var match;

        compiled.regex.lastIndex = 0;
        while ((match = compiled.regex.exec(source)) !== null) {
          var fullMatch = match[0];
          var prefix = match[1];
          var matchedText = match[2];
          var globalMatchIndex = windowStart + match.index;
          var matchKey = globalMatchIndex + ":" + fullMatch.length;
          var matchStart = globalMatchIndex + prefix.length;
          var matchEnd = globalMatchIndex + fullMatch.length;

          var tokenRange = findTokenRange(matchedText, compiled.rule.kept);

          if (!tokenRange) continue;

          var tokenStart = matchStart + tokenRange.start;
          var tokenEnd = matchStart + tokenRange.end;

          // Consume one mark here, whether or not the template matched it.
          if (SENTENCE_END_REGEX.test(normalizedText.charAt(tokenEnd))) {
            tokenEnd += 1;
          }

          if (!scanAll && (tokenStart < range.start || tokenStart >= range.end)) continue;

          if (endsSentence && !/^[^\p{L}\p{N}_'’]*$/u.test(normalizedText.slice(matchEnd))) continue;

          if (seenMatches.has(matchKey)) continue;
          seenMatches.add(matchKey);
          matchCount += 1;
          // The range was found even when the captured word is outside the class.
          if (compiled.classSlots && !matchesWordClasses(compiled.classSlots, match)) continue;

          var tokenIndex = tokens.byStart.get(tokenStart);
          var beforeToken = beforeTokenText(normalizedText, tokenStart);
          var afterToken = normalizedText.slice(tokenEnd);
          if (tokenRange.count === 1 && !compiled.rule.kept &&
              isAdjacentToCensoredToken(beforeToken, afterToken)) continue;

          // A span can cross several decisions. Preserve the first blocker
          // in rule evaluation order, including abstentions and kept gaps.
          var firstOccupied = decisions.length;
          var endIndex = tokenIndex;
          while (endIndex < tokens.positions.length && tokens.positions[endIndex].start < tokenEnd) {
            var position = tokens.positions[endIndex];
            if (position.occupied !== null) firstOccupied = Math.min(firstOccupied, position.occupied);
            if (tracing) position.traced = true;
            endIndex += 1;
          }
          var overlap = decisions[firstOccupied];
          if (overlap && !tracing) continue;
          var decision = candidateDecision(compiled.rule, policy);
          var traceSlot;
          var traceAlternative;

          if (tracing) {
            var slotKey = tokenStart + ":" + tokenEnd;
            traceSlot = traceSlots.get(slotKey);
            if (!traceSlot) {
              traceSlot = {
                tokenIndex: tokenIndex,
                tokenSpan: tokenRange.count,
                textStart: tokenStart,
                textEnd: tokenEnd,
                winner: null,
                alternatives: []
              };
              traceSlots.set(slotKey, traceSlot);
            }
            traceAlternative = {
              rule: compiled.rule,
              tier: tierForRule(compiled),
              candidates: compiled.rule.candidates,
              decision: decision,
              status: overlap ? "blocked" : decision ? "winner" : "abstain"
            };
            if (overlap) traceAlternative.blockedBy = overlap.rule;
            traceSlot.alternatives.push(traceAlternative);
            if (!overlap && !traceSlot.winner) traceSlot.winner = traceAlternative;
          }
          if (overlap) continue;

          for (var i = tokenIndex; i < endIndex; i += 1) tokens.positions[i].occupied = decisions.length;
          if (!decision) {
            decisions.push({
              rule: compiled.rule,
              tier: tierForRule(compiled),
              score: 0,
              margin: 0,
              support: 0,
              source: "abstain",
              word: "",
              tokenIndex: tokenIndex,
              tokenSpan: tokenRange.count,
              textStart: tokenStart,
              textEnd: tokenEnd
            });
            continue;
          }

          var formattedWord = formatReplacement(decision.word, beforeToken, afterToken,
            normalizedText.slice(matchStart, compiled.rule.kept ? tokenEnd : Math.max(matchEnd, tokenEnd)),
            tokens.positions[tokenIndex].uppercase);

          var replacement = {
            rule: compiled.rule,
            tier: tierForRule(compiled),
            score: decision.score,
            margin: decision.margin,
            support: decision.support,
            source: decision.source,
            word: formattedWord,
            tokenIndex: tokenIndex,
            tokenSpan: tokenRange.count,
            textStart: tokenStart,
            textEnd: tokenEnd
          };
          replacements.push(replacement);
          decisions.push(replacement);
        }
        return matchCount;
      }

      (fullScan ? [{ start: 0, end: normalizedText.length }] : ranges).forEach(function scanRange(range) {
        // An anchored leading blank can only pass the range check at offset zero.
        if (startsWithBlank && range.start > 0) return;
        var windowStart = fullScan || startsSentence ? 0 : Math.max(0, range.start - 32);
        var windowEnd = fullScan ? normalizedText.length : Math.min(normalizedText.length, range.end + 32);
        scanMatches(fullScan ? normalizedText : normalizedText.slice(windowStart, windowEnd),
          windowStart, range, fullScan);
      });

      // Word windows are normally exact. Fall back for punctuation-heavy or
      // cross-cue rows where the lexical range was only an approximation.
      if (!fullScan && matchCount < ranges.length) {
        scanMatches(normalizedText, 0, { start: 0, end: normalizedText.length }, true);
      }
      });

    replacements.sort(function sortByPosition(left, right) {
      return left.textStart - right.textStart;
    });
    decisions.sort(function sortByPosition(left, right) {
      return left.textStart - right.textStart;
    });

    if (!replacements.length) {
      return resultWithTrace({ text: text, replacements: replacements, decisions: decisions });
    }

    var cursor = 0;
    var patchedParts = [];

    replacements.forEach(function applyReplacement(replacement) {
      patchedParts.push(normalizedText.slice(cursor, replacement.textStart));
      patchedParts.push(replacement.word);
      cursor = replacement.textEnd;
    });

    patchedParts.push(normalizedText.slice(cursor));

    return resultWithTrace({
      text: patchedParts.join(""),
      replacements: replacements,
      decisions: decisions
    });
  }

  // Conservative cache check: true if a template could match the raw text or the text as
  // applyDeterministicRules preprocesses it.
  function templatesMatch(templates, text) {
    var candidateData = [text, insertVirtualSentencePunctuation(ignoreNonSpeechLabels(normalizeCensoredTokens(text)))]
      .map(candidateRuleData);

    return templates.some(function matchesTemplate(template) {
      var entry = RULE_ENTRIES_BY_TEMPLATE.get(template);
      return Boolean(entry && candidateData.some(function hasRange(data) { return data.ranges.has(entry.index); }));
    });
  }

  var exports = Object.freeze({
    CENSORED_TOKEN: CENSORED_TOKEN,
    CENSORED_TOKEN_REGEX: CENSORED_TOKEN_REGEX,
    ALLOWED_WORDS: ALLOWED_WORDS,
    NOT_CENSORED_WORDS: data.NOT_CENSORED_WORDS,
    RULE_WORDS: RULE_WORDS,
    DETERMINISTIC_RULES: DETERMINISTIC_RULES,
    normalizeCensoredTokens: normalizeCensoredTokens,
    formatWordCase: formatWordCase,
    applyDeterministicRules: applyDeterministicRules,
    templatesMatch: templatesMatch
  });

  root.UncensoredRules = exports;
  if (typeof module === "object" && module.exports) {
    module.exports = exports;
  }
})();
