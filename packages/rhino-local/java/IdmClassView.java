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
 * What {@code e.javaException.getClass()} answers in an IDM script, and the class and package that
 * leads to. The tenant's class is not here to be asked, so {@link CrestType} and {@link CrestPackage}
 * answer the members measured on AIC (2026-12-29, docs/api/24) from the class's name; Rhino wraps
 * their methods and strings as it does any Java object's. Every other public member of
 * {@code java.lang.Class} or {@code java.lang.Package} faults {@code idm-exception/unmeasured}, and a
 * name neither has reads {@code undefined}, as measured.
 */
final class IdmClassView extends NativeJavaObject {
  private static final long serialVersionUID = 1L;
  private static final String CREST = "org.forgerock.json.resource";
  private static final Set<String> CLASS_ANSWERS = names(
      "getName", "getSimpleName", "getCanonicalName", "getTypeName", "getPackage", "getSuperclass", "isInstance", "equals", "toString",
      "name", "simpleName", "canonicalName", "typeName", "package", "superclass");
  private static final Set<String> PACKAGE_ANSWERS = names("getName", "name");
  private static final Set<String> CLASS_MEMBERS = members(Class.class);
  private static final Set<String> PACKAGE_MEMBERS = members(Package.class);

  /** A view of a tenant's exception: {@link IdmExceptionView}, or {@link IdmCauseView} of what it wraps. */
  interface Thrown {
    /** The class the exception names, as a script sees it. */
    Object type(Context cx, Scriptable scope);
    /** The exception it wraps, as a script sees it, or null. */
    Object cause(Context cx, Scriptable scope);
  }

  private final transient Answers object;

  IdmClassView(Scriptable scope, Answers object) {
    super(scope, object, object.getClass());
    this.object = object;
  }

  private static Set<String> names(String... all) { return new HashSet<String>(Arrays.asList(all)); }

  /** A type's public methods and the bean properties Rhino makes of its getters. */
  static Set<String> members(Class<?> type) {
    Set<String> found = new HashSet<String>();
    for (Method method : type.getMethods()) {
      String name = method.getName();
      found.add(name);
      int prefix = name.startsWith("get") ? 3 : name.startsWith("is") && method.getReturnType() == boolean.class ? 2 : 0;
      if (prefix == 0 || name.length() == prefix || method.getParameterCount() != 0) continue;
      String bean = name.substring(prefix);
      boolean acronym = bean.length() > 1 && Character.isUpperCase(bean.charAt(1));
      found.add(acronym ? bean : Character.toLowerCase(bean.charAt(0)) + bean.substring(1));
    }
    return found;
  }

  private boolean exists(String name) {
    if ("__iterator__".equals(name) || "toJSON".equals(name)) throw object.unmeasured(name.equals("toJSON") ? "JSON.stringify" : "enumeration");
    return (object instanceof CrestType ? CLASS_MEMBERS : PACKAGE_MEMBERS).contains(name);
  }

  @Override
  public Object get(String name, Scriptable start) {
    if (!exists(name)) return NOT_FOUND;
    if ((object instanceof CrestType ? CLASS_ANSWERS : PACKAGE_ANSWERS).contains(name)) return super.get(name, start);
    throw object.unmeasured(name);
  }

  @Override public boolean has(String name, Scriptable start) { return exists(name); }
  @Override public Object get(int index, Scriptable start) { throw object.unmeasured("[" + index + "]"); }
  @Override public boolean has(int index, Scriptable start) { throw object.unmeasured("[" + index + "]"); }
  @Override public Object[] getIds() { throw object.unmeasured("enumeration"); }

  /** The Java object behind a view. One stands for one class or package of one run, so Rhino's {@code ===} holds. */
  public abstract static class Answers {
    final HostCalls host;
    final String name;

    Answers(HostCalls host, String name) {
      this.host = host;
      this.name = name;
    }

    EmulationFailure unmeasured(String member) {
      return host.unmeasured("e.javaException's " + (this instanceof CrestType ? "getClass()" : "getClass().getPackage()") + ": " + member + " of " + name);
    }

    public String getName() { return name; }
  }

  /** A tenant exception's class. */
  public static final class CrestType extends Answers {
    CrestType(HostCalls host, String name) { super(host, name); }

    private String named(String member) {
      if (name.indexOf('$') >= 0) throw unmeasured(member);
      return name;
    }

    private String packageName() { return name.substring(0, Math.max(0, name.lastIndexOf('.'))); }

    public String getSimpleName() { return named("getSimpleName").substring(name.lastIndexOf('.') + 1); }
    public String getCanonicalName() { return named("getCanonicalName"); }
    public String getTypeName() { return name; }
    public CrestPackage getPackage() { return host.crestPackage(packageName()); }

    /** Each measured as a direct subclass of ResourceException, and none of another in the list. */
    private static final Set<String> PLACED = new HashSet<String>();
    static {
      for (String one : new String[] {"BadRequest", "Conflict", "Forbidden", "InternalServerError", "NotFound", "NotSupported", "Permanent", "PreconditionFailed", "Retryable", "Uncategorized"})
        PLACED.add(CREST + "." + one + "Exception");
    }
    private static final String RESOURCE = CREST + ".ResourceException";
    private static String above(String type) { return PLACED.contains(type) ? RESOURCE : ABOVE.get(type); }
    /** Whether {@code type} is {@code other} or, as far as is known, extends it. */
    private static boolean below(String type, String other) {
      for (String one = type; one != null; one = above(one)) if (one.equals(other)) return true;
      return false;
    }

    /** What is above a cause's class, each measured; what is above another class is not known. */
    private static final Map<String, String> ABOVE = new HashMap<String, String>();
    static {
      for (String cause : new String[] {"EntryNotFoundException", "AssertionFailureException", "ConstraintViolationException"})
        ABOVE.put("org.forgerock.opendj.ldap." + cause, "org.forgerock.opendj.ldap.LdapException");
      ABOVE.put("org.forgerock.openidm.script.ScriptThrownException", "javax.script.ScriptException");
      ABOVE.put("java.lang.IllegalArgumentException", "java.lang.RuntimeException");
      ABOVE.put("java.lang.NoSuchMethodException", "java.lang.ReflectiveOperationException");
      ABOVE.put("java.lang.ArrayIndexOutOfBoundsException", "java.lang.IndexOutOfBoundsException");
      ABOVE.put("org.forgerock.json.JsonValueException", "org.forgerock.json.JsonException");
      ABOVE.put("javax.script.ScriptException", "java.lang.Exception");
      ABOVE.put("org.mozilla.javascript.JavaScriptException", "org.mozilla.javascript.RhinoException");
      ABOVE.put("org.mozilla.javascript.EcmaError", "org.mozilla.javascript.RhinoException");
      ABOVE.put(CREST + ".ServiceUnavailableException", CREST + ".RetryableException");
    }

    public CrestType getSuperclass() {
      String above = above(name);
      if (above == null) throw unmeasured("getSuperclass");
      return host.crestType(above);
    }

    public boolean isInstance(Object value) {
      if (!(value instanceof HostCalls.HostException)) throw unmeasured("isInstance of another object");
      String other = ((HostCalls.HostException) value).exceptionClass();
      if (below(other, name)) return true;
      if (below(other, RESOURCE) && below(name, RESOURCE)) return false;
      throw unmeasured("isInstance");
    }

    @Override public String toString() { return "class " + name; }
  }

  /** The package of a tenant exception's class. */
  public static final class CrestPackage extends Answers {
    CrestPackage(HostCalls host, String name) { super(host, name); }

    @Override public String toString() { throw unmeasured("toString"); }
  }

  /** {@code getClass} as Rhino shows any Java object's: its text and its complaint about an argument are Rhino's own. */
  static final class GetClass extends NativeJavaMethod {
    private static final long serialVersionUID = 1L;
    private static final Method GET_CLASS;
    static {
      try { GET_CLASS = Object.class.getMethod("getClass"); }
      catch (NoSuchMethodException e) { throw new ExceptionInInitializerError(e); }
    }

    GetClass(Scriptable scope) {
      super(GET_CLASS, "getClass");
      org.mozilla.javascript.ScriptRuntime.setFunctionProtoAndParent(this, scope);
    }

    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      if (args.length == 0 && thisObj instanceof Thrown) return ((Thrown) thisObj).type(cx, scope);
      return super.call(cx, scope, thisObj, args);
    }
  }
}
