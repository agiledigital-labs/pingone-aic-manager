import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import org.mozilla.javascript.Context;
import org.mozilla.javascript.NativeJavaObject;
import org.mozilla.javascript.Scriptable;

/**
 * {@code e.javaException} for a tenant error caught in an IDM script. On AIC it is a CREST
 * ResourceException subclass; here it is {@link HostCalls.HostException}, which is not, so every
 * member that would expose the difference faults {@code idm-exception/unmeasured} instead of
 * answering for the wrong class. Measured (2026-11-08 and 2026-12-27, docs/api/24): the message,
 * code, reason, detail and server-error getters, each also as a bean property.
 *
 * <p>{@code getClass()}, and the {@code class} bean, answer an {@link IdmClassView} built from the class
 * the error names (measured 2026-12-29, docs/api/24). The method is Rhino's own wrapper of
 * {@code Object.getClass}, so its text and arity error are Rhino's. {@code getCause()} and
 * {@code cause} answer null or an {@link IdmCauseView}, by what the error says it wraps; an error
 * whose cause was not measured says nothing, and reading it faults.
 *
 * <p>Membership answers from AIC's own member list (measured 2026-12-27): {@code name in view} is
 * {@code true} for a listed name and {@code false} for any other, whose read is {@code undefined}.
 * A listed member this class does not reproduce faults on read. Enumeration ({@code Object.keys},
 * {@code for…in}, {@code JSON.stringify}) always faults: the probe did not record the order.
 * {@code Object.getOwnPropertyNames} and {@code Object.getOwnPropertyDescriptor}
 * are refused by Rhino with a TypeError for every Java object before it asks the object. Symbol-keyed
 * operations are left as Rhino answers them for any Java object.
 *
 * <p><b>Known limit, not gated</b> (sol-e15ab r7): this gate is on member lookup. A native Java
 * method borrowed from another object ({@code new java.lang.Object().getClass.call(e.javaException)},
 * {@code Function.prototype.call}, {@code java.lang.reflect.Method.invoke}, a borrowed
 * {@code Throwable.getMessage}) has Rhino unwrap the receiver itself, and passing the view as a
 * Java argument ({@code Class.isInstance(e.javaException)}) unwraps it too; either way native code
 * reaches the backing {@link HostCalls.HostException} and answers with its class, membership or
 * method results, with no fault. Closing that would mean gating Rhino's receiver unwrapping while keeping the
 * admitted calls working, or withholding {@code javaException} altogether; neither is worth it for
 * a reflective idiom no observed script uses. docs/rhino-local-gaps.md records it.
 */
final class IdmExceptionView extends NativeJavaObject implements IdmClassView.Thrown {
  private static final long serialVersionUID = 1L;
  /** Members passed to the real object. Rhino's own String conversion calls Object.toString directly. */
  private static final Set<String> ADMITTED = new HashSet<String>(Arrays.asList(
      "getCode", "getDetail", "getReason", "getMessage", "getLocalizedMessage", "isServerError", "toString",
      "code", "detail", "reason", "message", "localizedMessage", "serverError"));
  /** The rest of AIC's member list: they exist there, and reading one here faults. */
  private static final Set<String> UNREPRODUCED = new HashSet<String>(Arrays.asList(
      "addSuppressed", "asPromise", "cacheControl", "equals", "fillInStackTrace", "getCacheControl",
      "getResourceApiVersion", "getStackTrace", "getSuppressed", "hashCode",
      "includeCauseInJsonValue", "initCause", "notify", "notifyAll", "printStackTrace", "resourceApiVersion",
      "setDetail", "setReason", "setResourceApiVersion", "setStackTrace", "stackTrace", "suppressed", "toJsonValue", "wait"));
  /** What only a ResourceException has: a throw whose code or message has the wrong type arrives as a class without them. */
  private static final Set<String> CREST_ONLY = new HashSet<String>(Arrays.asList(
      "getCode", "getDetail", "getReason", "isServerError", "code", "detail", "reason", "serverError", "asPromise", "cacheControl", "getCacheControl",
      "getResourceApiVersion", "includeCauseInJsonValue", "resourceApiVersion", "setDetail", "setReason", "setResourceApiVersion", "toJsonValue"));
  private final transient HostCalls.HostException exception;
  private transient Object getClass;
  private transient Object getCause;

  IdmExceptionView(Scriptable scope, HostCalls.HostException exception) {
    super(scope, exception, HostCalls.HostException.class);
    this.exception = exception;
  }

  @Override public Object type(Context cx, Scriptable scope) { return IdmCauseView.wrap(cx, scope, exception.type()); }
  @Override public Object cause(Context cx, Scriptable scope) { return IdmCauseView.wrap(cx, scope, exception.wrapped()); }

  private boolean lacks(String name) {
    return CREST_ONLY.contains(name) && "org.forgerock.json.JsonValueException".equals(exception.exceptionClass());
  }

  @Override
  public Object get(String name, Scriptable start) {
    if (lacks(name)) return NOT_FOUND;
    if (ADMITTED.contains(name)) return super.get(name, start);
    if ("getClass".equals(name)) {
      if (getClass == null) getClass = new IdmClassView.GetClass(parent);
      return getClass;
    }
    if ("class".equals(name)) return type(Context.getCurrentContext(), parent);
    if ("getCause".equals(name)) {
      if (getCause == null) getCause = new IdmCauseView.GetCause(parent);
      return getCause;
    }
    if ("cause".equals(name)) return cause(Context.getCurrentContext(), parent);
    if (UNREPRODUCED.contains(name)) {
      throw exception.unmeasured("e.javaException." + name + " (supported: the getters getMessage, getCode, getReason, getDetail, getLocalizedMessage and isServerError, their bean properties, toString, getClass and getCause)");
    }
    // for…in asks for an __iterator__ before it enumerates.
    if ("__iterator__".equals(name)) throw exception.unmeasured("enumerating e.javaException's members (their order is unmeasured)");
    // JSON.stringify asks for a toJSON before it serializes.
    if ("toJSON".equals(name)) throw exception.unmeasured("JSON.stringify of e.javaException");
    return NOT_FOUND;
  }

  @Override
  public Object get(int index, Scriptable start) {
    throw exception.unmeasured("e.javaException[" + index + "]");
  }

  @Override
  public boolean has(String name, Scriptable start) {
    // for…in asks for an __iterator__ before it enumerates.
    if ("__iterator__".equals(name)) throw exception.unmeasured("enumerating e.javaException's members (their order is unmeasured)");
    // JSON.stringify asks for a toJSON before it serializes.
    if ("toJSON".equals(name)) throw exception.unmeasured("JSON.stringify of e.javaException");
    if (lacks(name)) return false;
    return ADMITTED.contains(name) || "getClass".equals(name) || "class".equals(name) || "getCause".equals(name) || "cause".equals(name) || UNREPRODUCED.contains(name);
  }

  @Override
  public boolean has(int index, Scriptable start) {
    throw exception.unmeasured(index + " in e.javaException");
  }

  @Override
  public Object[] getIds() {
    throw exception.unmeasured("enumerating e.javaException's members (their order is unmeasured)");
  }
}
