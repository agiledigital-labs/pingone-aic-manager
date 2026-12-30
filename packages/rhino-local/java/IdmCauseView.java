import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import org.mozilla.javascript.Context;
import org.mozilla.javascript.NativeJavaMethod;
import org.mozilla.javascript.NativeJavaObject;
import org.mozilla.javascript.Scriptable;

/**
 * What {@code e.javaException.getCause()} answers in an IDM script when it is not null: the exception
 * the tenant's own error wraps. {@link Cause} answers the members measured on AIC (2026-12-29,
 * docs/api/24); every other one that exists there faults {@code idm-exception/unmeasured}, and a name
 * that does not reads {@code undefined}, as measured.
 */
final class IdmCauseView extends NativeJavaObject implements IdmClassView.Thrown {
  private static final long serialVersionUID = 1L;
  private static final Set<String> ANSWERS = names("getMessage", "getLocalizedMessage", "toString", "message", "localizedMessage");
  private static final Set<String> MEMBERS = IdmClassView.members(Throwable.class);
  private static final Set<String> LDAP_MEMBERS = names("getMessageObject", "getResult", "getResultCode", "messageObject", "result", "resultCode");

  /** The members a script's exceptions add; none was read but to see that they are there. */
  private static final Map<String, Set<String>> SCRIPT_MEMBERS = new HashMap<String, Set<String>>();
  static {
    for (Class<?> one : new Class<?>[] {javax.script.ScriptException.class, org.mozilla.javascript.JavaScriptException.class, org.mozilla.javascript.EcmaError.class})
      SCRIPT_MEMBERS.put(one.getName(), IdmClassView.members(one));
    Set<String> thrown = new HashSet<String>(SCRIPT_MEMBERS.get("javax.script.ScriptException"));
    thrown.add("getValue");
    thrown.add("value");
    SCRIPT_MEMBERS.put("org.forgerock.openidm.script.ScriptThrownException", thrown);
  }

  private final transient Cause object;

  IdmCauseView(Scriptable scope, Cause object) {
    super(scope, object, Cause.class);
    this.object = object;
  }

  private static Set<String> names(String... all) { return new HashSet<String>(Arrays.asList(all)); }

  @Override public Object type(Context cx, Scriptable scope) { return wrap(cx, scope, object.host.crestType(object.type)); }
  @Override public Object cause(Context cx, Scriptable scope) { return wrap(cx, scope, object.cause()); }

  static Object wrap(Context cx, Scriptable scope, Object value) {
    return value == null ? null : cx.getWrapFactory().wrapAsJavaObject(cx, scope, value, null);
  }

  private boolean exists(String name) {
    if ("__iterator__".equals(name)) throw object.unmeasured("enumeration");
    if ("toJSON".equals(name)) throw object.unmeasured("JSON.stringify");
    Set<String> script = SCRIPT_MEMBERS.get(object.type);
    return MEMBERS.contains(name) || (script != null && script.contains(name)) || (object.type.startsWith("org.forgerock.opendj.ldap.") && LDAP_MEMBERS.contains(name));
  }

  @Override
  public Object get(String name, Scriptable start) {
    if (!exists(name)) return NOT_FOUND;
    if ("getClass".equals(name)) return new IdmClassView.GetClass(parent);
    if ("class".equals(name)) return type(Context.getCurrentContext(), parent);
    if ("getCause".equals(name)) return new GetCause(parent);
    if ("cause".equals(name)) return cause(Context.getCurrentContext(), parent);
    if (ANSWERS.contains(name)) return super.get(name, start);
    throw object.unmeasured(name);
  }

  @Override public boolean has(String name, Scriptable start) { return exists(name); }
  @Override public Object get(int index, Scriptable start) { throw object.unmeasured("[" + index + "]"); }
  @Override public boolean has(int index, Scriptable start) { throw object.unmeasured("[" + index + "]"); }
  @Override public Object[] getIds() { throw object.unmeasured("enumeration"); }

  /** The exception behind a view, one per tenant error, so Rhino's {@code ===} holds between two reads. */
  public static final class Cause {
    final HostCalls host;
    final String type;
    private final String message;
    private final String text;
    private final Object next;
    private Cause cause;

    private Cause(HostCalls host, Map<String, Object> cause) {
      this.host = host;
      type = Json.optionalString(cause, "class");
      message = Json.optionalString(cause, "message");
      text = Json.optionalString(cause, "text");
      next = cause.get("cause");
    }

    /** The cause an error names, or null where it names none. */
    static Cause of(HostCalls host, Object cause) {
      return cause == null ? null : new Cause(host, Json.asObject(cause, "host error cause"));
    }

    Cause cause() {
      if (cause == null) cause = of(host, next);
      return cause;
    }

    EmulationFailure unmeasured(String member) { return host.unmeasured("e.javaException.getCause(): " + member + " of " + type); }

    public String getMessage() { return message; }
    public String getLocalizedMessage() { return message; }
    @Override public String toString() {
      if (text == null) throw unmeasured("toString");
      return text;
    }
  }

  /** {@code getCause} as Rhino shows any Java exception's: its text and its complaint about an argument are Rhino's own. */
  static final class GetCause extends NativeJavaMethod {
    private static final long serialVersionUID = 1L;
    private static final Method GET_CAUSE;
    static {
      try { GET_CAUSE = Throwable.class.getMethod("getCause"); }
      catch (NoSuchMethodException e) { throw new ExceptionInInitializerError(e); }
    }

    GetCause(Scriptable scope) {
      super(GET_CAUSE, "getCause");
      org.mozilla.javascript.ScriptRuntime.setFunctionProtoAndParent(this, scope);
    }

    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      if (args.length == 0 && thisObj instanceof IdmClassView.Thrown) return ((IdmClassView.Thrown) thisObj).cause(cx, scope);
      return super.call(cx, scope, thisObj, args);
    }
  }
}
