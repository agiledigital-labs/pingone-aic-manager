import java.util.ArrayList;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.mozilla.javascript.BaseFunction;
import org.mozilla.javascript.Callable;
import org.mozilla.javascript.ConsString;
import org.mozilla.javascript.Context;
import org.mozilla.javascript.Function;
import org.mozilla.javascript.JavaScriptException;
import org.mozilla.javascript.NativeArray;
import org.mozilla.javascript.NativeJSON;
import org.mozilla.javascript.NativeObject;
import org.mozilla.javascript.ScriptRuntime;
import org.mozilla.javascript.Scriptable;
import org.mozilla.javascript.ScriptableObject;
import org.mozilla.javascript.Undefined;
import org.mozilla.javascript.WrappedException;
import org.mozilla.javascript.Wrapper;
import org.mozilla.javascript.json.JsonParser;

/**
 * Opt-in AM bridge. Reuses IDM's host transport and sticky fatal state, not its evaluator.
 *
 * <p>The trusted journey preamble calls this function once per verb to obtain Java function
 * objects, and installs those as the binding methods. Nothing author code can reach holds the
 * bridge: each returned function keeps it in a Java field, and its {@code __parent__} is the
 * global scope. So a refused call, a host call and the harvest cannot be redirected by rebinding
 * a closure variable, a global name or a built-in such as {@code JSON} or {@code
 * Function.prototype.apply}. Runner deletes the bridge's own global before author code runs.
 */
final class AmHostBridge extends BaseFunction {
  final IdmContextFactory state;
  final HostCalls calls;
  private Scriptable top;
  private Function errorType;
  private Scriptable objectProto;
  private Scriptable arrayProto;
  private Scriptable runtime;
  private Scriptable action;
  private String errorMessage;
  /** What the Action's withHeader / withStage / withDescription left, by response field. */
  private final Map<String, String> responseText = new LinkedHashMap<String, String>();
  /** Script logger lines, held in Java so they survive a throw and cannot be rebound by author code. */
  private final java.util.List<String[]> logs = new ArrayList<String[]>();

  AmHostBridge(String id, long timeoutMs) {
    state = new IdmContextFactory(timeoutMs, "AM harness timeout");
    calls = new HostCalls(id, state);
  }

  EmulationFailure missing(String behavior) {
    return missing(behavior, null);
  }

  /** {@code id}: the runtime's stable harness-fault id for this refusal, or null if it has none. */
  EmulationFailure missing(String behavior, String id) {
    EmulationFailure failure =
        new EmulationFailure("missing", "Missing journey behavior: " + behavior);
    failure.info.put("missing", Collections.singletonList(behavior));
    if (id != null) {
      Map<String, Object> fault = new java.util.LinkedHashMap<String, Object>();
      fault.put("id", id);
      fault.put("message", behavior);
      failure.info.put("faults", Collections.singletonList(fault));
    }
    return state.fail(failure);
  }

  private EmulationFailure protocol(String message) {
    return state.fail(new EmulationFailure("protocol", message));
  }

  EmulationFailure protocolFailure(String message) {
    return protocol(message);
  }

  /** The refusal a {@code host('refusal', behavior)} function throws, for a Java-side binding. */
  EmulationFailure refusal(String behavior) {
    return missing(behavior, "not-mocked/" + behavior);
  }

  private <T extends BaseFunction> T expose(T function) {
    function.setParentScope(top);
    function.setPrototype(ScriptableObject.getFunctionPrototype(top));
    return function;
  }

  private static Object arg(Object[] args, int index) {
    return index < args.length ? args[index] : Undefined.instance;
  }

  @Override
  public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
    String verb = Context.toString(arg(args, 0));
    if ("missing".equals(verb)) throw missing(Context.toString(arg(args, 1)));
    if ("install".equals(verb)) {
      if (top != null) throw protocol("journey bridge installed twice");
      if (!(arg(args, 1) instanceof Scriptable) || !(arg(args, 2) instanceof Scriptable)) {
        throw protocol("journey bridge install arguments");
      }
      top = ScriptableObject.getTopLevelScope(scope);
      Object error = ScriptableObject.getProperty(top, "Error");
      if (!(error instanceof Function)) throw protocol("journey bridge: Error constructor");
      errorType = (Function) error;
      objectProto = ScriptableObject.getObjectPrototype(top);
      arrayProto = ScriptableObject.getArrayPrototype(top);
      runtime = (Scriptable) args[1];
      action = (Scriptable) args[2];
      return Undefined.instance;
    }
    if (top == null) throw protocol("journey bridge used before install");
    switch (verb) {
      case "refusal":
        return expose(new Refusal(Context.toString(arg(args, 1))));
      case "notMocked":
        return expose(new NotMocked());
      case "method":
        return expose(new HostMethod(Context.toString(arg(args, 1))));
      case "http":
        return expose(new HttpSend());
      case "errorMessage":
        return expose(new ErrorMessage());
      case "chain":
        return expose(new Chain());
      case "responseText":
        return expose(
            new ResponseText(Context.toString(arg(args, 1)), Context.toString(arg(args, 2))));
      case "log":
        return expose(new LogPush());
      case "unsupported":
        return expose(new Unsupported());
      case "observe":
        if (!(arg(args, 1) instanceof Callable)) throw protocol("journey bridge observe arguments");
        if (args[1] instanceof Refusal) return args[1];
        return expose(new Observe((Callable) args[1], Context.toString(arg(args, 2))));
      default:
        throw protocol("journey bridge verb: " + verb);
    }
  }

  /** A binding method the emulator does not implement. Uncatchable by the script. */
  private final class Refusal extends BaseFunction {
    private final String behavior;

    Refusal(String behavior) {
      this.behavior = behavior;
    }

    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      throw refusal(behavior);
    }
  }

  /**
   * Replaces the runtime's __rhinoLocalFail: every "rhino-local:" diagnostic is an approximation
   * the local runtime cannot stand behind, so it fails the run as missing. The decision is made
   * here, by which function was called, never by reading an error's text after a script could
   * have touched it.
   */
  private final class Unsupported extends BaseFunction {
    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      String message = Context.toString(arg(args, 0));
      // The runtime passes a harness-fault id as the second argument; the
      // emulated AIC errors (which a journey also treats as missing) have none.
      Object id = args.length > 1 ? args[1] : Undefined.instance;
      throw missing(
          message.startsWith("rhino-local: ") ? message.substring(13) : message,
          id instanceof CharSequence ? id.toString() : null);
    }
  }

  /** A binding member measured in docs/api: runs the local implementation and says so. */
  private final class Observe extends BaseFunction {
    private final Callable original;
    private final String behavior;

    Observe(Callable original, String behavior) {
      this.original = original;
      this.behavior = behavior;
    }

    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      calls.note("measured", behavior + " runs locally as measured", UTILS_SOURCE);
      return original.call(cx, scope, thisObj, args);
    }
  }

  /** Replacement for the generated stubs' global hook, kept for any caller that names it. */
  private final class NotMocked extends BaseFunction {
    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      throw missing(Context.toString(arg(args, 0)) + "." + Context.toString(arg(args, 1)));
    }
  }

  private static final String UTILS_SOURCE =
      "docs/api/12-script-bindings-matrix.md (utils, utils.crypto.subtle)";
  private static final String BODY_SOURCE =
      "docs/api/12-script-bindings-matrix.md (httpClient.send body serialization)";
  private static final String NONJSON_SOURCE =
      "docs/api/12-script-bindings-matrix.md (§5 non-JSON values in an object body, 2026-11-04)";
  private static final String FAILURE_SOURCE =
      "docs/api/25-journey-runtime.md (httpClient connection failures, 2026-11-25)";
  private static final String FORM_SOURCE =
      "docs/api/12-script-bindings-matrix.md (§6 the httpClient.send form option, 2026-11-25)";
  private static final String CONS_SOURCE =
      "docs/api/12-script-bindings-matrix.md (§7 which values httpClient.send accepts, 2026-11-25)";
  private static final String CONTENT_SOURCE =
      "docs/api/12-script-bindings-matrix.md (openidm write content with an undefined value,"
          + " 2026-12-27)";

  private static final String NO_METHOD =
      "Can't find method org.forgerock.openam.integration.idm.scripting.IdmIntegrationServiceScriptWrapper.";
  private static final String ACTION_SOURCE =
      "docs/api/12-script-bindings-matrix.md (openidm.action content and params, 2026-12-29)";

  /** True when the parsed headers carry exactly the Content-Type every measurement sent. */
  private static boolean jsonContentType(Object headers) {
    if (!(headers instanceof Map)) return false;
    for (Map.Entry<?, ?> header : ((Map<?, ?>) headers).entrySet()) {
      if ("content-type".equalsIgnoreCase(String.valueOf(header.getKey()))) {
        return "application/json".equals(header.getValue());
      }
    }
    return false;
  }
  private static final java.util.Set<String> MAP_HIDDEN =
      new java.util.HashSet<String>(
          java.util.Arrays.asList(
              "__rhinoLocalMapEntries",
              "__noSuchMethod__",
              "toJSON",
              "toString",
              "get",
              "put",
              "containsKey",
              "size",
              "keySet",
              "entrySet",
              "values"));
  private static final java.util.Set<String> LIST_HIDDEN =
      new java.util.HashSet<String>(
          java.util.Arrays.asList("size", "get", "isEmpty", "contains", "toArray", "iterator"));
  private static java.lang.reflect.Method descriptorMethod;

  /** ScriptableObject.getOwnPropertyDescriptor is protected; it is the one read that sees accessors. */
  private ScriptableObject descriptor(Context cx, ScriptableObject object, Object id) {
    try {
      if (descriptorMethod == null) {
        java.lang.reflect.Method method =
            ScriptableObject.class.getDeclaredMethod(
                "getOwnPropertyDescriptor", Context.class, Object.class);
        method.setAccessible(true);
        descriptorMethod = method;
      }
      return (ScriptableObject) descriptorMethod.invoke(object, cx, id);
    } catch (java.lang.reflect.InvocationTargetException e) {
      throw protocol("journey value descriptor: " + e.getCause());
    } catch (ReflectiveOperationException | RuntimeException e) {
      throw protocol("journey value descriptor: " + e);
    }
  }

  /**
   * Serializes a script value to JSON text in Java, from the value itself: no toJSON, no global
   * JSON, no script-reachable function runs. Anything whose JSON form would not be the value — a
   * custom prototype, an accessor, a hidden or array-named property, a hole, a cycle, a non-finite
   * number, undefined, a function, a host object — is missing, never rewritten or thrown as a
   * catchable error. The exception is an httpClient.send body, where docs/api/12 §5 measured what
   * AIC does with non-JSON values and the encoder does the same: NaN and ±Infinity become strings,
   * -0 is -0.0, a java.util.Date is an integer timestamp (0 measured for epoch 0; other values
   * written as epoch milliseconds, assumed), and a cycle of plain objects throws AIC's catchable
   * InternalError (measured for a root self-cycle, assumed for other shapes). An Error is missing. A JS Date, RegExp or function, which AIC sends as a dump of the
   * Rhino object, is missing with a message saying so.
   */
  private final class Encoder {
    private final Context cx;
    private final String where;
    private final String nullUnder;
    /** openidm content: undefined strictly below this path is written as null. */
    private final String contentAt;
    /** The content is a patch, whose array elements stay missing when undefined. */
    private final boolean patch;
    /** An openidm.action call: its content and its params, "[3]", have measured conversions. */
    private final boolean action;
    private final boolean wire;
    private final StringBuilder out = new StringBuilder();
    private final IdentityHashMap<Object, Boolean> active = new IdentityHashMap<Object, Boolean>();
    /** Set when undefined was written as null under nullUnder, or inside openidm content. */
    boolean nulled;
    boolean contentNulled;
    /** Why wire text may differ from AIC's: each names a shape docs/api/12 did not measure. */
    final java.util.TreeSet<String> assumed = new java.util.TreeSet<String>();
    /** docs/api/12 §5 conversions this body used, each a measured provenance note. */
    final java.util.TreeSet<String> measured = new java.util.TreeSet<String>();
    /** The httpClient.send body root and the active depth below it, to tell a root self-cycle. */
    private Object bodyRoot;
    private int bodyDepth = -1;

    Encoder(Context cx, String where, String nullUnder) {
      this(cx, where, nullUnder, null, "", false);
    }

    /**
     * nullUnder: undefined at or below this path is written as null (measured for HTTP bodies).
     * contentAt: undefined strictly below this path is written as null (measured for
     * openidm.create, update, patch and action content). wire: numbers are rendered as AIC's httpClient
     * writes them.
     */
    Encoder(Context cx, String where, String nullUnder, String contentAt, String label, boolean wire) {
      this.cx = cx;
      this.where = where;
      this.nullUnder = nullUnder;
      this.contentAt = contentAt;
      this.patch = "openidm.patch".equals(label);
      this.action = "openidm.action".equals(label);
      this.wire = wire;
    }

    private boolean under(String path) {
      return nullUnder.isEmpty()
          || path.equals(nullUnder)
          || path.startsWith(nullUnder + ".")
          || path.startsWith(nullUnder + "[");
    }

    /**
     * docs/api/12: a number literal goes out as a Java double (1 is 1.0, measured for integers up
     * to 1e6 at any depth); a boxed java.lang.Integer or Long goes out as written (measured).
     * Anything else is flagged, since its form on the wire was not measured.
     */
    private String wireNumber(Object value, double number, boolean wrapped) {
      if (wrapped && (value instanceof Integer || value instanceof Long)) return value.toString();
      if (value instanceof Integer || value instanceof Long) {
        // Measured: a boxed Integer or Long goes out as written. Here a boxed value reaches the
        // script as a plain number, so it cannot be told from a number the engine itself holds
        // as an Integer ('abc'.length, indexOf, a Java size()). Those were measured too and go out
        // the same way; a JSON.parse result was never sent to a tenant, and the note is for it.
        assumed.add(
            "httpClient body text for a number the script engine holds as a Java "
                + value.getClass().getSimpleName()
                + ": written as an integer, which is measured for a boxed value and for length,"
                + " indexOf and size() results, and assumed for a JSON.parse result");
        return value.toString();
      } else if (!(value instanceof Double)) {
        assumed.add(
            "httpClient body text for a number held as a Java "
                + value.getClass().getSimpleName());
      } else if (number != Math.rint(number) || Math.abs(number) > 1e6) {
        assumed.add(
            "httpClient body text for a fractional number or an integer past 1e6, written as a"
                + " Java double");
      }
      return wrapped && !(value instanceof Double) ? value.toString() : Double.toString(number);
    }

    /**
     * docs/api/12 §4 (2026-11-04), exact: in printable ASCII only {@code "} and {@code \\} are
     * escaped (no {@code \/}); other BMP characters go out raw (é, U+00A0, U+2028, U+FEFF, U+007F
     * measured); {@code \n}/{@code \t} short; other C0 controls as backslash-u00XX in upper-case
     * hex; a surrogate pair, and a lone high surrogate, as upper-case backslash-u escapes. Keys go
     * through here too, as measured. What §4 did not sample is written the same way and flagged.
     */
    private String wireString(String value) {
      StringBuilder out = new StringBuilder(value.length() + 2).append('"');
      for (int i = 0; i < value.length(); i++) {
        char c = value.charAt(i);
        if (c == '"' || c == '\\') out.append('\\').append(c);
        else if (c == '\n') out.append("\\n");
        else if (c == '\t') out.append("\\t");
        else if (c == '\r' || c == '\b' || c == '\f') {
          assumed.add(
              "httpClient body text for \\r, \\b or \\f in a string, written as a short escape"
                  + " (docs/api/12 §4 measured only \\n and \\t)");
          out.append(c == '\r' ? "\\r" : c == '\b' ? "\\b" : "\\f");
        } else if (c < 0x20 || Character.isSurrogate(c)) {
          if (Character.isLowSurrogate(c)
              && !(i > 0 && Character.isHighSurrogate(value.charAt(i - 1)))) {
            assumed.add(
                "httpClient body text for a lone low surrogate, written as an upper-case escape like"
                    + " the measured lone high surrogate");
          }
          out.append(String.format(java.util.Locale.ROOT, "\\u%04X", (int) c));
        } else {
          if (c >= 0x80 && c <= 0x9f) {
            assumed.add(
                "httpClient body text for a C1 control character (U+0080-U+009F), written raw like"
                    + " the measured U+007F and other non-ASCII");
          }
          out.append(c);
        }
      }
      return out.append('"').toString();
    }

    /** True inside an httpClient.send body, where docs/api/12 §5 applies. */
    private boolean inBody(String path) {
      return nullUnder != null && under(path);
    }

    /** The body-relative path a script author recognises: body, body.d, body[0]. */
    private String bodyPath(String path) {
      String rel = path.substring(nullUnder.length());
      if (!rel.isEmpty() && rel.charAt(0) != '.' && rel.charAt(0) != '[') rel = "." + rel;
      return "body" + rel;
    }

    /** A §5 conversion: measured under an object key; inside an array it is the same guess. */
    private void converted(String behavior, String path) {
      measured.add(behavior);
      inArray(path);
    }

    private void inArray(String path) {
      if (bodyPath(path).indexOf('[') >= 0) {
        assumed.add(
            "httpClient body text for NaN, ±Infinity, -0 or a java.util.Date inside an array,"
                + " written as measured under an object key (docs/api/12 §5)");
      }
    }

    /** §5: AIC sends a dump of the Rhino object, which nothing here can reproduce. */
    private EmulationFailure dump(String what, String path) {
      return missing("httpClient.send " + bodyPath(path) + " is " + what + " (docs/api/12 §5)");
    }

    private EmulationFailure shape(String what, String path) {
      return missing(where + what + (path.isEmpty() ? "" : " at " + path));
    }

    private String child(String path, Object id) {
      return path.isEmpty() ? String.valueOf(id) : path + "." + id;
    }

    String text() {
      return out.toString();
    }

    Encoder write(Object value, String path) {
      boolean wrapped = false;
      Object unwrapped = value instanceof Wrapper ? ((Wrapper) value).unwrap() : value;
      if (unwrapped != null && unwrapped.getClass() == java.util.Date.class && inBody(path)) {
        long time = ((java.util.Date) unwrapped).getTime();
        if (time == 0) {
          converted("httpClient.send body java.util.Date(0) is sent as the integer 0", path);
        } else {
          // §5 measured only epoch 0, where milliseconds, seconds and microseconds all give 0.
          assumed.add(
              "httpClient body text for a java.util.Date other than epoch 0, written as epoch"
                  + " milliseconds (docs/api/12 §5 measured only Date(0), which every unit sends"
                  + " as 0)");
          inArray(path);
        }
        out.append(Long.toString(time));
        return this;
      }
      if (value instanceof ScriptableObject && inBody(path)) {
        String type = ((ScriptableObject) value).getClassName();
        if ("Date".equals(type)) {
          throw dump(
              "a JS Date: AIC sends a ~1 KB dump of the Rhino NativeDate object without the time"
                  + " value, not the date; send date.toISOString() or date.getTime()",
              path);
        }
        if ("RegExp".equals(type)) {
          throw dump(
              "a RegExp: AIC sends a ~1 KB dump of the Rhino NativeRegExp object without its source"
                  + " or flags; send regexp.source as a string",
              path);
        }
        if ("Error".equals(type)) {
          // Unmeasured: §5 sent no Error. It is a built-in like Date and RegExp, which AIC dumps,
          // so recording any guessed text could pass a body assertion AIC would fail.
          throw missing(
              "httpClient.send "
                  + bodyPath(path)
                  + " is an Error: what AIC sends for one is unmeasured (it most likely dumps the"
                  + " Rhino object, as it does a JS Date or RegExp, docs/api/12 §5); send"
                  + " e.message or String(e)");
        }
        if (value instanceof Function) {
          throw dump(
              "a function: AIC sends a ~1.7 KB dump of the Rhino function object, which exposes the"
                  + " script's name, its encoded source and the name of every binding and variable"
                  + " in the script; leave it out of the body",
              path);
        }
      }
      if (unwrapped instanceof MapFacade && inKeptKey) {
        String separator = "{";
        for (Map.Entry<String, Object> field : ((MapFacade) unwrapped).delegate().entrySet()) {
          out.append(separator).append(Json.quote(field.getKey())).append(':');
          write(field.getValue(), child(path, field.getKey()));
          separator = ",";
        }
        out.append(",".equals(separator) ? "}" : "{}");
        return this;
      }
      if (unwrapped instanceof SequenceFacade && inKeptKey) {
        int index = 0;
        out.append('[');
        for (Object item : ((SequenceFacade) unwrapped).delegate()) {
          if (index > 0) out.append(',');
          write(item, path + "[" + index++ + "]");
        }
        out.append(']');
        return this;
      }
      if (value instanceof Wrapper) {
        Object raw = ((Wrapper) value).unwrap();
        if (!(raw instanceof CharSequence || raw instanceof Boolean || raw instanceof Number)) {
          throw shape("host object", path);
        }
        value = raw;
        wrapped = true;
      }
      if (value == null) {
        out.append("null");
      } else if (value == Undefined.instance || value == Scriptable.NOT_FOUND) {
        if (contentAt != null && path.startsWith(contentAt) && path.length() > contentAt.length()) {
          if (patch && path.endsWith("]")) {
            // One such patch (of an LDAP-mapped list) failed on AIC with an encoding error.
            throw missing(where + "undefined array element in a patch value at " + path);
          }
          contentNulled = true;
        } else {
          if (nullUnder == null || !under(path)) throw shape("undefined", path);
          nulled = true;
        }
        out.append("null");
      } else if (value instanceof Boolean) {
        out.append(value.toString());
      } else if (value instanceof CharSequence) {
        out.append(wire ? wireString(value.toString()) : Json.quote(value.toString()));
      } else if (value instanceof Number) {
        double number = ((Number) value).doubleValue();
        boolean nonFinite = Double.isNaN(number) || Double.isInfinite(number);
        boolean negativeZero = number == 0 && 1 / number < 0;
        if ((nonFinite || negativeZero) && !wrapped && inBody(path)) {
          if (negativeZero) {
            converted("httpClient.send body -0 is sent as -0.0", path);
            out.append("-0.0");
          } else {
            converted(
                "httpClient.send body NaN and ±Infinity are sent as the strings \"NaN\","
                    + " \"Infinity\" and \"-Infinity\"",
                path);
            String text = Double.isNaN(number) ? "NaN" : number > 0 ? "Infinity" : "-Infinity";
            out.append(wire ? wireString(text) : Json.quote(text));
          }
          return this;
        }
        if (action && path.startsWith("[2]") && !wrapped && (nonFinite || negativeZero)) {
          if (nonFinite) {
            calls.note("measured", "openidm.action content NaN and ±Infinity are sent as strings", ACTION_SOURCE);
          } else {
            calls.note("assumed", "openidm.action content -0 is sent as 0: an endpoint's JSON text of it is", null);
          }
          out.append(nonFinite ? Json.quote(ScriptRuntime.numberToString(number, 10)) : "0");
          return this;
        }
        if (nonFinite || negativeZero) {
          throw shape("non-finite or negative-zero number", path);
        }
        out.append(
            wire ? wireNumber(value, number, wrapped) : ScriptRuntime.numberToString(number, 10));
      } else if (value instanceof Function) {
        throw shape("function", path);
      } else if (!(value instanceof ScriptableObject)) {
        throw shape("host object", path);
      } else {
        object((ScriptableObject) value, path);
      }
      return this;
    }

    /**
     * Whether this is in one of the two state keys a social login keeps as Java maps, which the next
     * script is handed as such again. Under any other key a script's own copy would not be.
     */
    private boolean inKeptKey;

    private void object(ScriptableObject object, String path) {
      boolean array = object instanceof NativeArray;
      String type = object.getClassName();
      if (!(array ? "Array".equals(type) : "Object".equals(type))) {
        throw shape(type + " object", path);
      }
      if (active.containsKey(object)) {
        if (inBody(path) && !array && bodyPath(path).indexOf('[') < 0) {
          // docs/api/12 §5 measured a root self-cycle (b.self = b): a catchable error, nothing
          // sent. Any other cycle of plain objects is assumed to fail the same way, since the
          // message names only [object Object].
          if (object == bodyRoot && active.size() == bodyDepth + 1) {
            calls.note(
                "measured",
                "httpClient.send body with a root self-cycle throws a catchable InternalError;"
                    + " nothing is sent",
                NONJSON_SOURCE);
          } else {
            calls.note(
                "assumed",
                "httpClient.send body with a cycle other than a root self-cycle throws the"
                    + " catchable InternalError measured for b.self = b (docs/api/12 §5)",
                null);
          }
          throw ScriptRuntime.constructError(
              "InternalError", "Cannot produce JSON from [object Object]");
        }
        throw shape("cyclic object", path);
      }
      if (object.getPrototype() != (array ? arrayProto : objectProto)) {
        throw shape("non-plain prototype", path);
      }
      if (nullUnder != null && path.equals(nullUnder)) {
        bodyRoot = object;
        bodyDepth = active.size();
      }
      active.put(object, Boolean.TRUE);
      java.util.Set<String> hidden =
          array
              ? LIST_HIDDEN
              : ownHidden(object, "__rhinoLocalMapEntries")
                  ? MAP_HIDDEN
                  : Collections.<String>emptySet();
      java.util.TreeMap<Integer, Object> elements = new java.util.TreeMap<Integer, Object>();
      LinkedHashMap<String, Object> fields = new LinkedHashMap<String, Object>();
      boolean numbered = false;
      for (Object id : object.getAllIds()) {
        if (array && "length".equals(id)) continue;
        String at =
            array && id instanceof Integer ? path + "[" + id + "]" : child(path, id);
        ScriptableObject desc = descriptor(cx, object, id);
        if (desc == null) continue;
        if (desc.has("get", desc) || desc.has("set", desc)) throw shape("accessor property", at);
        Object item = desc.get("value", desc);
        if (!ScriptRuntime.toBoolean(desc.get("enumerable", desc))) {
          if (hidden.contains(String.valueOf(id)) && item instanceof Function) continue;
          // The method guard hides __noSuchMethod__ on plain objects nested in a service's data.
          if ("__noSuchMethod__".equals(String.valueOf(id)) && item instanceof Function) continue;
          throw shape("non-enumerable property", at);
        }
        if (array) {
          if (!(id instanceof Integer)) throw shape("array property", at);
          elements.put((Integer) id, item);
        } else {
          numbered |= id instanceof Integer;
          fields.put(String.valueOf(id), item);
        }
      }
      if (array) {
        long length = ((NativeArray) object).getLength();
        if (elements.size() != length) throw shape("array hole", path);
        out.append('[');
        int index = 0;
        for (Map.Entry<Integer, Object> element : elements.entrySet()) {
          if (index++ > 0) out.append(',');
          write(element.getValue(), path + "[" + element.getKey() + "]");
        }
        out.append(']');
      } else {
        out.append('{');
        boolean first = true;
        if (action && "[3]".equals(path)) fields = parameters(fields, numbered);
        for (Map.Entry<String, Object> field : fields.entrySet()) {
          if (!first) out.append(',');
          first = false;
          out.append(wire ? wireString(field.getKey()) : Json.quote(field.getKey())).append(':');
          // By the key itself: a printed path cannot tell "a.b" from b in a.
          if (active.size() == 1 && where.startsWith("journey state ")) {
            inKeptKey = "claims_set".equals(field.getKey()) || "socialOAuthData".equals(field.getKey());
          }
          write(field.getValue(), child(path, field.getKey()));
        }
        out.append('}');
      }
      active.remove(object);
    }

    /** openidm.action's params as AM sends them (docs/api/12): strings, without the empty ones. */
    private LinkedHashMap<String, Object> parameters(Map<String, Object> given, boolean numbered) {
      if (numbered) {
        calls.note("measured", "openidm.action params with a numeric key are an InternalError", ACTION_SOURCE);
        throw ScriptRuntime.constructError(
            "InternalError",
            "class java.lang.Integer cannot be cast to class java.lang.String (java.lang.Integer and"
                + " java.lang.String are in module java.base of loader 'bootstrap')");
      }
      LinkedHashMap<String, Object> sent = new LinkedHashMap<String, Object>();
      for (Map.Entry<String, Object> one : given.entrySet()) {
        Object value = one.getValue();
        String name = one.getKey();
        if (value == null || Undefined.isUndefined(value)) {
          calls.note("measured", "an openidm.action parameter that is undefined or null is left out", ACTION_SOURCE);
        } else if (value instanceof CharSequence || value instanceof Wrapper) {
          sent.put(name, value);
        } else if (value instanceof Number || value instanceof Boolean) {
          calls.note("measured", "an openidm.action parameter that is a number or a boolean is sent as Java's text of it", ACTION_SOURCE);
          sent.put(name, javaText(value));
        } else {
          String at = child("[3]", name);
          Object plain = Json.parse(new Encoder(cx, where, null, at, "", false).write(value, at).text());
          calls.note("measured", "an openidm.action parameter that is an object or an array is refused", ACTION_SOURCE);
          calls.note("assumed", "that refusal's javaException has the code 400", null);
          throw thrown(cx, "The value '" + javaText(plain) + "' for additional parameter '" + name
              + "' is not of expected type String", "400", null);
        }
      }
      return sent;
    }

    /** A script's plain value as Java's String.valueOf gives it, a number being a double. */
    private String javaText(Object value) {
      if (value instanceof Number) return Double.toString(((Number) value).doubleValue());
      StringBuilder text = new StringBuilder();
      if (value instanceof Map) {
        for (Map.Entry<?, ?> one : ((Map<?, ?>) value).entrySet()) {
          text.append(text.length() == 0 ? "" : ", ").append(one.getKey()).append('=').append(javaText(one.getValue()));
        }
        return "{" + text + "}";
      }
      if (value instanceof List) {
        String between = "";
        for (Object one : (List<?>) value) {
          text.append(between).append(javaText(one));
          between = ", ";
        }
        return "[" + text + "]";
      }
      return String.valueOf(value);
    }

    private boolean ownHidden(ScriptableObject object, String name) {
      ScriptableObject desc = descriptor(cx, object, name);
      return desc != null
          && !ScriptRuntime.toBoolean(desc.get("enumerable", desc))
          && desc.get("value", desc) instanceof Function;
    }
  }

  /** The arguments array as JSON, refusing values JSON would silently rewrite. */
  private Object encode(
      Context cx, String label, Object[] values, String nullUnder, String contentAt) {
    Encoder encoder =
        new Encoder(cx, "AM host " + label + " argument: ", nullUnder, contentAt, label, false);
    encoder.out.append('[');
    for (int i = 0; i < values.length; i++) {
      if (i > 0) encoder.out.append(',');
      encoder.write(values[i], "[" + i + "]");
    }
    encoder.out.append(']');
    if (encoder.nulled) {
      calls.note("measured", "httpClient.send body undefined is sent as null", BODY_SOURCE);
    }
    if (encoder.contentNulled) {
      calls.note("measured", label + " content holding undefined is sent as null",
          "openidm.action".equals(label) ? ACTION_SOURCE : CONTENT_SOURCE);
    }
    return Json.parse(encoder.text());
  }

  private Object toJs(Context cx, Object value) {
    try {
      return new JsonParser(cx, top).parseValue(Json.stringify(value));
    } catch (JsonParser.ParseException e) {
      throw protocol("AM host result is not JSON: " + e.getMessage());
    }
  }

  /** One host round trip; a tenant-shaped host error becomes a catchable JavaException. */
  private Object invoke(Context cx, String method, Object input) {
    Object result;
    try {
      result = calls.call(method, input);
    } catch (WrappedException e) {
      if (!(e.getWrappedException() instanceof HostCalls.HostException)) throw e;
      HostCalls.HostException host = (HostCalls.HostException) e.getWrappedException();
      throw thrown(cx, host.getMessage(), String.valueOf(host.getCode()), host.detail());
    }
    return toJs(cx, result);
  }

  /** What a refusal by IDM, or by AM on the way to it, throws in a script. */
  private JavaScriptException thrown(Context cx, String message, String code, Object detail) {
    Scriptable error = errorType.construct(cx, top, new Object[] {message});
    ScriptableObject.putProperty(error, "name", "JavaException");
    ScriptableObject.putProperty(error, "code", code);
    ScriptableObject.putProperty(error, "detail", toJs(cx, detail));
    return new JavaScriptException(error, null, 0);
  }

  private final class HostMethod extends BaseFunction {
    private final String method;

    HostMethod(String method) {
      this.method = method;
    }

    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      if ("query".equals(method) && args.length == 3 && args[2] instanceof CharSequence) {
        calls.note(
            "measured",
            "openidm.query with a string as its fields argument finds no such method",
            "docs/api/12-script-bindings-matrix.md (openidm.query fields argument, 2026-12-27)");
        throw ScriptRuntime.constructError(
            "InternalError", NO_METHOD + "query(string,object,string).");
      }
      if ("action".equals(method)) checkAction(args);
      // docs/api/12: undefined anywhere inside the content is sent as null, so a schema default
      // does not land. The content is the third argument of all four.
      boolean content = "create".equals(method) || "update".equals(method)
          || "patch".equals(method) || "action".equals(method);
      return invoke(cx, method, encode(cx, "openidm." + method, args, null, content ? "[2]" : null));
    }

    /** AM finds no `action` that takes undefined for its content, params or fields. */
    private void checkAction(Object[] args) {
      StringBuilder types = new StringBuilder();
      boolean missing = false;
      for (int i = 0; i < args.length; i++) {
        boolean none = Undefined.isUndefined(args[i]);
        missing |= none && i >= 2;
        types.append(i == 0 ? "" : ",").append(
            none ? "org.mozilla.javascript.Undefined"
                : args[i] == null ? "null" : args[i] instanceof CharSequence ? "string" : "object");
      }
      if (!missing) return;
      calls.note("measured", "openidm.action with undefined as a whole argument finds no such method", ACTION_SOURCE);
      throw ScriptRuntime.constructError("InternalError", NO_METHOD + "action(" + types + ").");
    }
  }

  /** The `.get()` of an httpClient future that could not connect. */
  private final class ThrowConnectionFailure extends BaseFunction {
    private final String tail;

    ThrowConnectionFailure(String tail) {
      this.tail = tail;
    }

    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      Scriptable error =
          errorType.construct(
              cx,
              top,
              new Object[] {
                "java.util.concurrent.ExecutionException:"
                    + " org.forgerock.openam.scripting.wrappers.HttpClientScriptException:"
                    + " java.lang.RuntimeException: "
                    + tail
              });
      // `name` is the constructor's, not an own enumerable key (docs/api/12, JavaException).
      ScriptableObject.defineProperty(error, "name", "JavaException", ScriptableObject.DONTENUM);
      throw new JavaScriptException(error, null, 0);
    }
  }

  /** Returns a fixed value; backs the response's json() and text(). */
  private final class Constant extends BaseFunction {
    private final Object value;

    Constant(Object value) {
      this.value = value;
    }

    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      return value;
    }
  }

  /** java.net.URLEncoder with UTF-8: the measured form encoding (docs/api/12 §6). */
  private static String formEncode(String text) {
    return java.net.URLEncoder.encode(text, java.nio.charset.StandardCharsets.UTF_8);
  }

  private static boolean hasLoneSurrogate(String text) {
    for (int i = 0; i < text.length(); i++) {
      char c = text.charAt(i);
      if (Character.isHighSurrogate(c) && i + 1 < text.length() && Character.isLowSurrogate(text.charAt(i + 1))) {
        i++;
      } else if (Character.isSurrogate(c)) {
        return true;
      }
    }
    return false;
  }

  /**
   * docs/api/12 §7: AIC's header map accepts only java.lang.String values. A value a script built
   * with {@code +} is a Rhino ConsString, a different class, and is refused like a number, a
   * boolean or an object, at {@code send} (not at {@code get}). null and undefined are omitted, and
   * an array of strings is accepted. The error text is {@code Cannot add values for key '<key>':
   * <the value's toString()>}, a catchable InternalError.
   */
  private Object checkHeaders(Context cx, Object options) {
    if (!(options instanceof ScriptableObject)) return options;
    Object headers = ScriptableObject.getProperty((Scriptable) options, "headers");
    if (!(headers instanceof ScriptableObject) || headers instanceof NativeArray) return options;
    ScriptableObject map = (ScriptableObject) headers;
    java.util.List<String> omitted = new ArrayList<String>();
    for (Object id : map.getIds()) {
      if (!(id instanceof CharSequence)) continue;
      String key = id.toString();
      Object value = concatenation(ScriptableObject.getProperty(map, key));
      if (value instanceof Wrapper) continue; // a Java object: the encoder decides what it is
      if (value == null || value == Undefined.instance) {
        calls.note("measured", "httpClient.send header whose value is null or undefined is omitted", CONS_SOURCE);
        omitted.add(key);
        continue;
      }
      String text;
      if (value instanceof ConsString) {
        calls.note(
            "measured",
            "httpClient.send header value built by concatenation (a Rhino ConsString, typeof"
                + " object) is refused with a catchable InternalError; .toString(), .concat,"
                + " String(x), slice, join and replace results are java.lang.String and pass",
            CONS_SOURCE);
        text = value.toString();
      } else if (value instanceof CharSequence) {
        continue;
      } else if (value instanceof Number) {
        calls.note(
            "measured",
            "httpClient.send header value that is a number, boolean, object or String object is"
                + " refused with a catchable InternalError; a number prints as a Java double"
                + " (1 is 1.0, 1e21 is 1.0E21)",
            CONS_SOURCE);
        text = Double.toString(((Number) value).doubleValue());
      } else if (value instanceof Boolean) {
        calls.note(
            "measured",
            "httpClient.send header value that is a number, boolean, object or String object is"
                + " refused with a catchable InternalError; a number prints as a Java double"
                + " (1 is 1.0, 1e21 is 1.0E21)",
            CONS_SOURCE);
        text = value.toString();
      } else if (value instanceof NativeArray) {
        NativeArray array = (NativeArray) value;
        for (int i = 0; i < array.getLength(); i++) {
          Object element = concatenation(array.get(i, array));
          if (!(element instanceof CharSequence) || element instanceof ConsString) {
            throw missing(
                "httpClient.send header array holding a value that is not a plain string: "
                    + key
                    + " (AIC throws a catchable InternalError that names its class loader,"
                    + " docs/api/12 §7)");
          }
        }
        calls.note(
            "assumed",
            "httpClient.send header array of strings is accepted (measured: the receiver saw"
                + " [\"a\",\"b\"] as a,b and [] as no header); one header line per element is"
                + " assumed, the receiver's echo cannot tell it from one joined line",
            null);
        continue;
      } else if (value instanceof ScriptableObject
          && ("Object".equals(((ScriptableObject) value).getClassName())
              || "String".equals(((ScriptableObject) value).getClassName()))) {
        calls.note(
            "measured",
            "httpClient.send header value that is a number, boolean, object or String object is"
                + " refused with a catchable InternalError; a number prints as a Java double"
                + " (1 is 1.0, 1e21 is 1.0E21)",
            CONS_SOURCE);
        text = Context.toString(value);
      } else {
        throw missing(
            "httpClient.send header value of an unmeasured type: " + key + " (docs/api/12 §7)");
      }
      throw ScriptRuntime.constructError(
          "InternalError", "Cannot add values for key '" + key + "': " + text);
    }
    if (omitted.isEmpty()) return options;
    // The tenant sends no such header; the mock sees the request without it, and the script's
    // own objects are left as they were.
    ScriptableObject source = (ScriptableObject) options;
    Scriptable copy = cx.newObject(top);
    for (Object id : source.getIds()) {
      if (!(id instanceof CharSequence) || "headers".equals(id.toString())) continue;
      ScriptableObject.putProperty(copy, id.toString(), ScriptableObject.getProperty(source, id.toString()));
    }
    Scriptable kept = cx.newObject(top);
    for (Object id : map.getIds()) {
      if (id instanceof CharSequence && !omitted.contains(id.toString()))
        ScriptableObject.putProperty(kept, id.toString(), ScriptableObject.getProperty(map, id.toString()));
    }
    ScriptableObject.putProperty(copy, "headers", kept);
    return copy;
  }

  /**
   * A concatenation held in a top-level variable reads back wrapped as a Java object; AIC refuses
   * it just as it refuses the bare one (measured 2026-12-27, docs/api/12 §7).
   */
  private static Object concatenation(Object value) {
    if (value instanceof Wrapper && ((Wrapper) value).unwrap() instanceof ConsString)
      return ((Wrapper) value).unwrap();
    return value;
  }

  /** A ConsString where AIC needs a java.lang.String throws a ClassCastException that names loaders. */
  private void refuseConcatenation(Object options) {
    if (!(options instanceof Scriptable)) return;
    Object method = concatenation(ScriptableObject.getProperty((Scriptable) options, "method"));
    if (method instanceof ConsString)
      throw missing(
          "httpClient.send method built by concatenation (AIC throws a catchable InternalError:"
              + " a ConsString cannot be cast to java.lang.String, with its class loader named;"
              + " docs/api/12 §7)");
    Object form = ScriptableObject.getProperty((Scriptable) options, "form");
    if (form instanceof ScriptableObject && !(form instanceof NativeArray)) {
      ScriptableObject map = (ScriptableObject) form;
      for (Object id : map.getIds()) {
        if (id instanceof CharSequence
            && concatenation(ScriptableObject.getProperty(map, id.toString())) instanceof ConsString)
          throw missing(
              "httpClient.send form value built by concatenation: "
                  + id
                  + " (AIC throws a catchable InternalError: a ConsString cannot be cast to"
                  + " java.lang.String, with its class loader named; use .toString(), docs/api/12 §7)");
      }
    }
  }

  private final class HttpSend extends BaseFunction {
    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      Object url = arg(args, 0);
      if (url == Undefined.instance || url == null) throw missing("httpClient.send with no URL");
      Object options = arg(args, 1);
      if (!ScriptableObject.isTrue(options)) options = cx.newObject(top);
      options = checkHeaders(cx, options);
      refuseConcatenation(options);
      // docs/api/12 (httpClient.send body serialization): undefined in a body goes out as null.
      Object input =
          encode(
              cx,
              "httpClient.send",
              new Object[] {Context.toString(url), options},
              "[1].body",
              null);
      // Passed the encoder above, so options is plain data with no accessor left to run.
      @SuppressWarnings("unchecked")
      java.util.List<Object> list = (java.util.List<Object>) input;
      @SuppressWarnings("unchecked")
      Map<String, Object> sent =
          list.get(1) instanceof Map
              ? (Map<String, Object>) list.get(1)
              : Collections.<String, Object>emptyMap();
      Map<String, Object> wire = new LinkedHashMap<String, Object>();
      java.util.TreeSet<String> assumed = new java.util.TreeSet<String>();
      if (sent.containsKey("form")) {
        // docs/api/12 §6: a form wins over a body and over the script's Content-Type, which AIC
        // replaces with application/x-www-form-urlencoded; every value must be a string.
        Object form = sent.get("form");
        if (!(form instanceof Map)) throw missing("httpClient.send form that is not an object");
        StringBuilder text = new StringBuilder();
        for (Map.Entry<?, ?> entry : ((Map<?, ?>) form).entrySet()) {
          if (!(entry.getValue() instanceof CharSequence)) {
            throw missing(
                "httpClient.send form value that is not a string: "
                    + entry.getKey()
                    + " (AIC throws a catchable InternalError for a number, null, undefined or array,"
                    + " docs/api/12 §6)");
          }
          if (hasLoneSurrogate(entry.getKey() + "=" + entry.getValue())) {
            assumed.add("httpClient form text with a lone surrogate");
          }
          if (text.length() > 0) text.append('&');
          text.append(formEncode(String.valueOf(entry.getKey())))
              .append('=')
              .append(formEncode(entry.getValue().toString()));
        }
        wire.put("body", text.toString());
        wire.put("contentType", "application/x-www-form-urlencoded");
        calls.note(
            "measured",
            "httpClient.send form option: a flat object of strings goes out as application/x-www-form-urlencoded (space is +, * is literal, ~ and everything else outside A-Za-z0-9 . - _ is UTF-8 percent-encoded), replacing the script's Content-Type and winning over a body",
            FORM_SOURCE);
        assumed.add("httpClient form pair order is the object's key order; the receiver's parse hid it");
      } else if (sent.containsKey("body")) {
        Object body = ScriptableObject.getProperty((ScriptableObject) options, "body");
        if (body instanceof Wrapper) body = ((Wrapper) body).unwrap();
        // Every docs/api/12 body measurement sent exactly this header.
        if (!jsonContentType(sent.get("headers"))) {
          assumed.add("httpClient body text without a Content-Type: application/json header");
        }
        if (body instanceof ConsString) {
          // docs/api/12 §7: only a java.lang.String body goes out as itself. A concatenation is
          // not one, so AIC serializes it as a JSON string and sets the Content-Type, replacing
          // the script's header whatever it was: the urlencoded body a script built with + arrives
          // quoted, as application/json.
          Encoder text = new Encoder(cx, "AM host httpClient.send body: ", "", null, "", true);
          text.write(body, "");
          assumed.addAll(text.assumed);
          for (String behavior : text.measured) calls.note("measured", behavior, NONJSON_SOURCE);
          wire.put("body", text.text());
          wire.put("contentType", "application/json; charset=UTF-8");
          calls.note(
              "measured",
              "httpClient.send string body built by concatenation (a Rhino ConsString) is sent as"
                  + " a JSON string, \"a=1\" with its quotes, as application/json; charset=UTF-8,"
                  + " replacing the script's Content-Type; a java.lang.String body (a literal,"
                  + " .toString(), String(x), JSON.stringify) is sent raw under the script's header",
              CONS_SOURCE);
        } else if (body instanceof CharSequence) {
          wire.put("body", body.toString());
          assumed.add("httpClient body text for a string body, sent as the string itself");
        } else {
          Encoder text = new Encoder(cx, "AM host httpClient.send body: ", "", null, "", true);
          text.write(body, "");
          if (!(body == null
              || body == Undefined.instance
              || (body instanceof ScriptableObject
                  && "Object".equals(((ScriptableObject) body).getClassName())))) {
            assumed.add("httpClient body text for a top-level non-object body");
          }
          assumed.addAll(text.assumed);
          for (String behavior : text.measured) calls.note("measured", behavior, NONJSON_SOURCE);
          wire.put("body", text.text());
          // docs/api/12 §3: a serialized body under Content-Type: application/json goes out with
          // the charset suffix. Any other header with a serialized body was not measured.
          if (jsonContentType(sent.get("headers")))
            wire.put("contentType", "application/json; charset=UTF-8");
        }
      }
      wire.put("assumed", new ArrayList<Object>(assumed));
      list.add(wire);
      Object reply = invoke(cx, "http", input);
      if (!(reply instanceof Scriptable)) throw protocol("journey HTTP reply shape");
      Scriptable shape = (Scriptable) reply;
      Object failure = ScriptableObject.getProperty(shape, "failure");
      if (failure instanceof CharSequence) {
        // docs/api/25-journey-runtime.md (httpClient connection failures, 2026-11-25): send()
        // returns a future and the failure is thrown by get(), as a catchable JavaException.
        calls.note(
            "measured",
            "httpClient.send to a host that cannot be reached returns a future whose get() throws a JavaException naming ExecutionException, HttpClientScriptException, RuntimeException and the connection error",
            FAILURE_SOURCE);
        Scriptable future = cx.newObject(top);
        ScriptableObject.putProperty(future, "get", expose(new ThrowConnectionFailure(failure.toString())));
        return future;
      }
      Object status = ScriptableObject.getProperty(shape, "status");
      Object body = ScriptableObject.getProperty(shape, "body");
      Object headers = ScriptableObject.getProperty(shape, "headers");
      double code = Context.toNumber(status);
      Scriptable response = cx.newObject(top);
      ScriptableObject.putProperty(response, "status", status);
      ScriptableObject.putProperty(response, "ok", code >= 200 && code < 300);
      ScriptableObject.putProperty(
          response, "headers", ScriptableObject.isTrue(headers) ? headers : cx.newObject(top));
      ScriptableObject.putProperty(response, "statusText", Context.toString(status));
      ScriptableObject.putProperty(response, "json", expose(new Constant(body)));
      Object text =
          body instanceof CharSequence
              ? body
              : NativeJSON.stringify(cx, top, body, null, Undefined.instance);
      ScriptableObject.putProperty(response, "text", expose(new Constant(text)));
      Scriptable future = cx.newObject(top);
      ScriptableObject.putProperty(future, "get", expose(new Constant(response)));
      return future;
    }
  }

  /** action.withErrorMessage: the message is held here, not in a script-visible global. */
  private final class ErrorMessage extends BaseFunction {
    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      errorMessage = Context.toString(arg(args, 0));
      return action;
    }
  }

  /**
   * Stands in for {@code __rhinoLocal.logs.push}: records the level and the already formatted
   * message of one {@code logger.*} call. The entries go on the response, thrown or not.
   */
  private final class LogPush extends BaseFunction {
    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      Object entry = arg(args, 0);
      if (!(entry instanceof Scriptable)) throw protocol("journey log entry");
      logs.add(
          new String[] {
            Context.toString(ScriptableObject.getProperty((Scriptable) entry, "level")),
            Context.toString(ScriptableObject.getProperty((Scriptable) entry, "message"))
          });
      return Undefined.instance;
    }
  }

  /**
   * action.withHeader / withStage / withDescription. The last call wins, a script value is sent as
   * its text ("NaN", "undefined", "[object Object]" and "a" for ["a"] included), and null or ""
   * sends nothing (all measured, docs/api/25-journey-runtime.md). A function and a date were measured
   * to be sent as text too; their text is not reproduced here, so they are refused.
   */
  private final class ResponseText extends BaseFunction {
    /** new String, new Number and a regular expression: measured to be sent as their text too. */
    private boolean boxedOrRegExp(Object value) {
      if (!(value instanceof Scriptable) || value instanceof Wrapper) {
        return false;
      }
      String name = ((Scriptable) value).getClassName();
      return name.equals("String") || name.equals("Number") || name.equals("RegExp");
    }

    private final String method;
    private final String field;

    ResponseText(String method, String field) {
      this.method = method;
      this.field = field;
    }

    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      if (args.length != 1) {
        throw missing("action." + method + " called with " + args.length + " arguments");
      }
      Object value = args[0];
      boolean plain =
          value == null
              || value instanceof CharSequence
              || value instanceof Number
              || value instanceof Boolean
              || value instanceof Undefined
              || value instanceof NativeObject
              || value instanceof NativeArray
              || boxedOrRegExp(value);
      if (!plain) {
        value = value instanceof Wrapper ? ((Wrapper) value).unwrap() : value;
        if (!(value instanceof CharSequence)) {
          throw missing(
              "action." + method + " value whose text is not modelled, such as a function or a date");
        }
      }
      String text = value == null ? "" : Context.toString(value);
      if (text.isEmpty()) {
        responseText.remove(field);
      } else {
        responseText.put(field, text);
      }
      return action;
    }
  }

  /**
   * The next-gen script's own global {@code outcome}, which AM reads when the script made no
   * {@code goTo} (measured 2026-12-24, docs/api/25-journey-runtime.md): a string primitive, or a
   * Java string. An empty string, a boolean, a number, a {@code new String(...)} and a
   * {@code const} route nowhere, and so answer null here.
   */
  private String globalOutcome() {
    Object value = ScriptableObject.getProperty(top, "outcome");
    if (value instanceof Wrapper) value = ((Wrapper) value).unwrap();
    return value instanceof CharSequence && ((CharSequence) value).length() > 0
        ? value.toString()
        : null;
  }

  /** action.withLockoutMessage: measured to have no visible effect. */
  private final class Chain extends BaseFunction {
    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      return action;
    }
  }

  /**
   * After author code: the node's effects, serialized in Java from the runtime object the trusted
   * preamble handed over. No global, built-in or toJSON is consulted, so author code cannot
   * redirect it short of rewriting that object itself. Failures here are emulation failures, never
   * script exceptions.
   */
  String harvest(Context cx) {
    return harvest(cx, false, null);
  }

  /**
   * A custom node's harvest: the same effects, plus {@code customRoute}, the route
   * {@link CustomNodeScope#route} decided, which the engine takes. No
   * {@code auditEntryDetail} is read: AM's audit rule was measured for Scripted Decision only, and
   * the custom script's variables live in a scope this bridge never sees.
   */
  String harvestCustom(Context cx, String route) {
    return harvest(cx, true, route);
  }

  /**
   * The harvest of a script whose context has its own result (a Configuration Provider's, or one an
   * OAuth2 exchange runs): the state effects, plus {@code config}, the text the preamble function
   * {@code reader} makes of the script's completion value and its globals, or null after a throw.
   * Such a context decides no outcome, so none is read.
   */
  String harvestConfig(Context cx, Scriptable scope, String reader, Object completion) {
    String effects = harvest(cx, true, null);
    Object config = null;
    if (reader != null) {
      Object read = ScriptableObject.getProperty(scope, reader);
      if (!(read instanceof Function)) throw protocol("configHarvest " + reader + " is not a function");
      config = ((Function) read).call(cx, scope, scope, new Object[] {completion});
      if (!(config instanceof CharSequence)) throw protocol("configHarvest did not answer text");
    }
    return effects.substring(0, effects.length() - 1)
        + ",\"config\":" + (config == null ? "null" : config.toString()) + "}";
  }

  private String harvest(Context cx, boolean custom, String customRoute) {
    if (top == null) throw protocol("journey bridge used before install");
    Object queued = ScriptableObject.getProperty(runtime, "callbacks");
    if (!(queued instanceof NativeArray)) throw missing("journey callbacks container");
    // Queued next-gen callbacks suspend the node even after goTo.
    Object outcome =
        ((NativeArray) queued).getLength() > 0
            ? null
            : ScriptableObject.getProperty(runtime, "outcome");
    if (outcome != null && !(outcome instanceof CharSequence)) {
      throw missing("journey outcome value");
    }
    // Without goTo the script's Action is not used at all: the outcome is the script's own global.
    boolean assigned = false;
    if (outcome == null && !custom && ((NativeArray) queued).getLength() == 0) {
      outcome = globalOutcome();
      assigned = outcome != null;
    }
    StringBuilder out = new StringBuilder("{\"effects\":{\"outcome\":");
    out.append(outcome == null ? "null" : Json.quote(outcome.toString()));
    StringBuilder maps = new StringBuilder();
    for (String bucket : new String[] {"shared", "transient"}) {
      Object root = ScriptableObject.getProperty(runtime, bucket);
      if (!(root instanceof ScriptableObject) || root instanceof NativeArray) {
        throw missing("journey state " + bucket + " container");
      }
      out.append(",\"").append(bucket).append("State\":{\"final\":");
      out.append(new Encoder(cx, "journey state " + bucket + " value: ", null).write(root, "").text());
      out.append('}');
      Object attributes = ScriptableObject.getProperty((Scriptable) root, "objectAttributes");
      boolean map =
          attributes instanceof ScriptableObject
              && ((ScriptableObject) attributes).has("__rhinoLocalMapEntries", (Scriptable) attributes);
      maps.append(maps.length() == 0 ? "" : ",")
          .append('"')
          .append(bucket)
          .append("\":")
          .append(map);
    }
    Object session = ScriptableObject.getProperty(runtime, "sessionProperties");
    if (session != Scriptable.NOT_FOUND
        && (!(session instanceof ScriptableObject) || session instanceof NativeArray)) {
      throw missing("journey session properties container");
    }
    out.append(",\"sessionProperties\":");
    out.append(
        session == Scriptable.NOT_FOUND
            ? "{}"
            : new Encoder(cx, "journey session property: ", null).write(session, "").text());
    out.append(",\"sessionWrites\":");
    Object written = ScriptableObject.getProperty(runtime, "sessionWrites");
    out.append(
        written == Scriptable.NOT_FOUND
            ? "{}"
            : new Encoder(cx, "journey session write: ", null).write(written, "").text());
    out.append(",\"callbacks\":");
    out.append(new Encoder(cx, "journey callbacks value: ", null).write(queued, "callbacks").text());
    out.append(",\"javaMapObjectAttributes\":{").append(maps).append("}}");
    out.append(",\"errorMessage\":");
    out.append(errorMessage == null ? "null" : Json.quote(errorMessage));
    out.append(",\"assignedOutcome\":").append(assigned);
    out.append(",\"responseText\":{");
    String comma = "";
    for (Map.Entry<String, String> entry : responseText.entrySet()) {
      out.append(comma).append(Json.quote(entry.getKey())).append(':');
      out.append(Json.quote(entry.getValue()));
      comma = ",";
    }
    out.append('}');
    // AM reads the top-level variable `auditEntryDetail` after the node evaluates (measured
    // 2026-11-25, docs/api/25-journey-runtime.md). Absent, undefined and null mean no entry; a
    // string or a map is kept; anything else (an array, a number, a boolean) fails the tree.
    if (custom) {
      out.append(",\"customRoute\":").append(customRoute == null ? "null" : Json.quote(customRoute));
      return out.append('}').toString();
    }
    Object audit = ScriptableObject.getProperty(top, "auditEntryDetail");
    if (audit == Scriptable.NOT_FOUND || audit == Undefined.instance || audit == null) {
      // no entry
    } else if (audit instanceof CharSequence
        || (audit instanceof ScriptableObject
            && !(audit instanceof NativeArray)
            && !(audit instanceof Function)
            && "Object".equals(((ScriptableObject) audit).getClassName()))) {
      out.append(",\"auditEntryDetail\":{\"value\":")
          .append(new Encoder(cx, "auditEntryDetail value: ", "").write(audit, "").text())
          .append('}');
    } else {
      // Only a top-level array was measured rejected; the engine labels the other kinds assumed.
      out.append(",\"auditEntryDetail\":{\"invalid\":")
          .append(audit instanceof NativeArray ? "\"array\"" : "\"other\"")
          .append('}');
    }
    return out.append('}').toString();
  }

  Map<String, Object> finish(String id, Map<String, Object> response) {
    calls.close();
    if (state.failure != null) {
      response =
          Runner.errorResponse(
              id,
              "timeout".equals(state.failure.info.get("kind")) ? "timeout" : "runtime_error",
              state.failure,
              null,
              -1,
              -1,
              null);
      Map<String, Object> fatal = new LinkedHashMap<String, Object>(state.failure.info);
      if (!state.missing.isEmpty()) fatal.put("missing", new ArrayList<String>(state.missing));
      response.put("emulation", fatal);
    }
    if (!logs.isEmpty()) {
      java.util.List<Object> lines = new ArrayList<Object>();
      for (String[] line : logs) {
        Map<String, Object> entry = new LinkedHashMap<String, Object>();
        entry.put("surface", "logger");
        entry.put("level", line[0]);
        entry.put("message", line[1]);
        entry.put("args", new ArrayList<Object>());
        lines.add(entry);
      }
      response.put("logs", lines);
    }
    response.put("missing", new ArrayList<String>(state.missing));
    response.put("provenance", calls.evidenceSnapshot());
    if (!calls.unanswered.isEmpty()) {
      response.put("unanswered", new ArrayList<Integer>(calls.unanswered));
    }
    return response;
  }
}
