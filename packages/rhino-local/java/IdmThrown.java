import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.mozilla.javascript.Context;
import org.mozilla.javascript.EcmaError;
import org.mozilla.javascript.JavaScriptException;
import org.mozilla.javascript.RhinoException;
import org.mozilla.javascript.ScriptRuntime;
import org.mozilla.javascript.Scriptable;
import org.mozilla.javascript.ScriptableObject;
import org.mozilla.javascript.Undefined;
import org.mozilla.javascript.WrappedException;
import org.mozilla.javascript.Wrapper;

/**
 * What an IDM script threw, for the emulator's error policy (src/idm/errors.ts), and the exception
 * that a caller's {@code e.javaException.getCause()} then gives. AIC wraps every throw in one
 * {@code ScriptThrownException}, which holds the thrown value and prints as its message and that
 * value (measured 2026-12-30, docs/api/24, "What a script throws").
 */
final class IdmThrown {
  private static final String THROWN = "org.forgerock.openidm.script.ScriptThrownException";
  private static final String SCRIPT = "javax.script.ScriptException";

  private IdmThrown() {}

  /** The name AIC compiles a script under: the SHA-1 of its source and type, and what runs it. Null without the latter. */
  static String tenantName(String source, String script) {
    if (script == null) return null;
    try {
      StringBuilder name = new StringBuilder();
      for (byte one : MessageDigest.getInstance("SHA-1").digest((source + "text/javascript").getBytes(StandardCharsets.UTF_8)))
        name.append(String.format("%02x", Integer.valueOf(one & 0xff)));
      return name.append(':').append(script).toString();
    } catch (NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
  }

  /** {@code tenantName} null: the place the script runs in was not measured, so no cause is named. */
  static Map<String, Object> of(RhinoException e, String sourceName, String tenantName) {
    try {
      Map<String, Object> result = read(e, sourceName, tenantName);
      IdmValues.wireValue(result); // a record IDM returned may hold itself, which only this finds
      return result;
    } catch (RhinoException | ClassCastException | StackOverflowError unreadable) {
      // The value contains itself or a Java object, has no text, or a getter of its own throws: what AIC makes of it was not read.
      Map<String, Object> result = new LinkedHashMap<String, Object>();
      result.put("kind", "unreadable");
      result.put("message", String.valueOf(unreadable.getMessage()));
      return result;
    }
  }

  private static Map<String, Object> read(RhinoException e, String sourceName, String tenantName) {
    Map<String, Object> result = new LinkedHashMap<String, Object>();
    String file = sourceName.equals(e.sourceName()) && tenantName != null ? tenantName : e.sourceName();
    if (e instanceof HostFailure) wrapped(result, ((HostFailure) e).host);
    else if (e instanceof WrappedException) wrapped(result, ((WrappedException) e).getWrappedException());
    else if (e instanceof JavaScriptException) value(result, (JavaScriptException) e, sourceName, file);
    else {
      String message = e.details(), type = "org.mozilla.javascript." + e.getClass().getSimpleName();
      result.put("kind", "error");
      result.put("class", e instanceof EcmaError ? ((EcmaError) e).getName() : e.getClass().getName());
      result.put("message", message);
      result.put("text", SCRIPT + ": " + message);
      result.put("cause", exception(THROWN, message, THROWN + ": " + message,
          exception(SCRIPT, message, null, exception(type, message + at(file, e.lineNumber()), null, null))));
    }
    if (tenantName == null) result.remove("cause");
    return result;
  }

  /** What a failed host call, or a refused read of its detail, throws into the script. A script that catches it and throws it again throws another exception. */
  static final class HostFailure extends JavaScriptException {
    private static final long serialVersionUID = 1L;
    final transient HostCalls.HostException host;
    private HostFailure(Object error, WrappedException at, HostCalls.HostException host) {
      super(error, at.sourceName(), at.lineNumber());
      this.host = host;
    }

    /** The script sees a JavaException whose message names the tenant's class. */
    static HostFailure of(WrappedException at, HostCalls.HostException host, Scriptable scope) {
      Scriptable error = ScriptRuntime.wrapException(at, scope, Context.getCurrentContext());
      ScriptableObject.putProperty(error, "message", host.toString());
      ((ScriptableObject) error).setAttributes("name", ScriptableObject.DONTENUM);
      return new HostFailure(error, at, host);
    }
  }

  private static String at(String file, int line) { return " (" + file + "#" + line + ")"; }

  /** {@code text} null: it prints as Java's own do, the class and the message. */
  private static Map<String, Object> exception(String type, String message, String text, Map<String, Object> cause) {
    Map<String, Object> result = new LinkedHashMap<String, Object>();
    result.put("class", type);
    result.put("message", message);
    result.put("text", text == null ? type + ": " + message : text);
    result.put("cause", cause);
    return result;
  }

  /** An exception no script caught. */
  private static void wrapped(Map<String, Object> result, Throwable thrown) {
    result.put("kind", "javaException");
    if (!(thrown instanceof HostCalls.HostException)) {
      String type = thrown.getClass().getName(), message = "Wrapped " + type + ": " + thrown.getMessage(), text = type + ": " + thrown.getMessage();
      result.put("class", type);
      result.put("message", message);
      result.put("text", text);
      result.put("cause", exception(THROWN, message, THROWN + ": " + message + " " + text, exception(type, thrown.getMessage(), null, null)));
      return;
    }
    HostCalls.HostException host = (HostCalls.HostException) thrown;
    host(result, host);
    Map<String, Object> value = new LinkedHashMap<String, Object>();
    value.put("code", Integer.valueOf(host.getCode()));
    value.put("reason", host.reason());
    value.put("message", host.getMessage());
    if (host.detail() != null) value.put("detail", host.detail());
    result.put("text", String.valueOf(value));
    if (!host.caused() || host.reason() == null) return;
    String message = host.wrapped() == null ? "Wrapped " + host : host.wrapped().getMessage();
    result.put("cause", exception(THROWN, message, THROWN + ": " + message + " " + value, null));
  }

  private static void host(Map<String, Object> result, HostCalls.HostException host) {
    result.put("class", host.exceptionClass());
    result.put("message", host.getMessage());
    result.put("code", Integer.valueOf(host.getCode()));
    result.put("detail", host.detail());
  }

  /** The class AIC names for a member of the wrong type (measured 2026-12-30). */
  private static String javaType(Object member) {
    if (member instanceof Map) return "java.util.HashMap";
    if (member instanceof List) return "java.util.ArrayList";
    if (member instanceof Long && ((Long) member).longValue() == ((Long) member).intValue()) return "java.lang.Integer";
    return member.getClass().getName();
  }

  /** A Java object of the script's own prints as this JVM's, not as AIC's. */
  private static void readable(Object plain) {
    if (plain instanceof Map) for (Map.Entry<?, ?> member : ((Map<?, ?>) plain).entrySet()) {
      if (member.getKey() == null) throw Context.reportRuntimeError("rhino-local: a thrown map with a null key"); // AIC fails on it itself
      readable(member.getValue());
    }
    else if (plain instanceof List) for (Object member : (List<?>) plain) readable(member);
    else if (plain != null && !(plain instanceof CharSequence || plain instanceof Number || plain instanceof Boolean))
      throw Context.reportRuntimeError("rhino-local: a thrown " + plain.getClass().getName());
  }

  private static void value(Map<String, Object> result, JavaScriptException thrown, String sourceName, String file) {
    Object value = thrown.getValue();
    if (value instanceof Wrapper && ((Wrapper) value).unwrap() instanceof HostCalls.HostException) {
      // `throw e.javaException`: the caller gets that exception itself, with the cause it had.
      HostCalls.HostException host = (HostCalls.HostException) ((Wrapper) value).unwrap();
      result.put("kind", "javaException");
      host(result, host);
      result.put("rethrown", Boolean.TRUE);
      if (host.caused()) result.put("cause", host.causeOnTheWire());
      return;
    }
    if (value instanceof CharSequence && value.toString().isEmpty()) {
      // AIC's own failure on an empty string.
      String failure = "java.lang.ArrayIndexOutOfBoundsException", message = "Index 0 out of bounds for length 0";
      result.put("kind", "string");
      result.put("value", "");
      result.put("text", "");
      result.put("message", message);
      result.put("cause", exception(THROWN, message, null, exception(failure, message, null, null)));
      return;
    }
    String message = thrown.details(); // Rhino read the text as the script threw: a getter counts that read first, as on AIC
    // Rhino gives this same text where toString failed, so ask again: that throw says the value does not print.
    if (value instanceof Scriptable && message.startsWith("[object ")) Context.toString(value);
    Object plain = IdmValues.javaValue(value);
    readable(plain);
    boolean error = value instanceof Scriptable && "Error".equals(((Scriptable) value).getClassName());
    result.put("kind", value instanceof Scriptable ? (error ? "error" : "object") : value instanceof CharSequence ? "string" : "primitive");
    result.put("value", plain);
    result.put("message", message);
    if (plain instanceof Map) {
      // AIC reads the members of the converted value: a hidden or inherited one is not there, and a getter ran once.
      Map<String, Object> members = Json.asObject(plain, "thrown value"), types = new LinkedHashMap<String, Object>();
      for (String key : new String[] {"code", "message"}) if (members.get(key) != null) types.put(key, javaType(members.get(key)));
      result.put("types", types);
      Object code = members.get("code");
      if (code != null) result.put("code", code instanceof Number ? Integer.valueOf(((Number) code).intValue()) : code);
      if (members.get("detail") != null) result.put("detail", members.get("detail"));
    }
    String type = "org.mozilla.javascript.JavaScriptException";
    Map<String, Object> cause = exception(type, message + at(file, thrown.lineNumber()), null, null);
    if (value == null || Undefined.isUndefined(value)) {
      result.put("text", cause.get("text"));
      result.put("cause", exception(THROWN, message, THROWN + ": " + message, cause));
      return;
    }
    if (plain instanceof Map) {
      Map<String, Object> members = Json.asObject(plain, "thrown value");
      if (error && sourceName.equals(members.get("fileName"))) members.put("fileName", file);
    }
    String text = String.valueOf(plain);
    result.put("text", text);
    result.put("cause", exception(THROWN, message, THROWN + ": " + message + " " + text, cause));
  }
}
