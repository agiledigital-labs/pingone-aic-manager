import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.mozilla.javascript.Context;
import org.mozilla.javascript.NativeJavaObject;
import org.mozilla.javascript.ScriptRuntime;
import org.mozilla.javascript.Scriptable;
import org.mozilla.javascript.WrappedException;

/**
 * What {@code e.javaException.getDetail()} answers in an IDM script: a JSON value as a Java object,
 * never null itself (measured on AIC 2026-12-30, docs/api/24, "The detail of e.javaException"). A
 * script reads it with {@link Detail}'s methods; a plain member read, {@code d.a}, is
 * {@code undefined}. Rhino wraps what the methods return as it does any Java object's. The rest of
 * AIC's member list faults {@code idm-exception/unmeasured}. Known limit: the TypeError for a call
 * with the wrong number of arguments names this class, not AIC's.
 */
final class IdmDetailView extends NativeJavaObject {
  private static final long serialVersionUID = 1L;
  private static final Set<String> ANSWERS = names(
      "get", "getObject", "asString", "asInteger", "asLong", "asDouble", "asNumber", "asBoolean", "asList", "asMap", "isNull", "isNotNull", "isMap",
      "isList", "isString", "isNumber", "isBoolean", "isDefined", "size", "keys", "toString", "object", "null", "notNull", "map", "list", "string", "number", "boolean");
  private static final Set<String> UNREPRODUCED = names(
      "add", "addIfNotNull", "addPermissive", "as", "asAsync", "asCollection", "asMapOfList", "class", "clear", "clone", "collection", "contains", "copy",
      "defaultTo", "defined", "diff", "equals", "expect", "forEach", "getClass", "getPointer", "hashCode", "isCollection", "isEqualTo", "iterator", "merge",
      "notify", "notifyAll", "patch", "pointer", "put", "putIfNotNull", "putPermissive", "remove", "required", "setObject", "spliterator", "stream", "wait");

  private final transient Detail object;

  IdmDetailView(Scriptable scope, Detail object) {
    super(scope, object, Detail.class);
    this.object = object;
  }

  private static Set<String> names(String... all) { return new HashSet<String>(Arrays.asList(all)); }

  @Override
  public Object get(String name, Scriptable start) {
    if (ANSWERS.contains(name)) return super.get(name, start);
    if (has(name, start)) throw object.unmeasured(name);
    return NOT_FOUND;
  }

  @Override
  public boolean has(String name, Scriptable start) {
    // for…in asks for an __iterator__ before it enumerates.
    if ("__iterator__".equals(name)) throw object.unmeasured("enumeration");
    return ANSWERS.contains(name) || UNREPRODUCED.contains(name);
  }

  @Override
  public void put(String name, Scriptable start, Object value) { throw object.unmeasured("setting " + name); }
  @Override public Object get(int index, Scriptable start) { throw object.unmeasured("[" + index + "]"); }
  @Override public boolean has(int index, Scriptable start) { throw object.unmeasured("[" + index + "]"); }
  @Override public Object[] getIds() { throw object.unmeasured("enumeration"); }

  /** The value behind a view, and where it is: a refusal names the place. */
  public static final class Detail {
    private final HostCalls.HostException owner;
    private final Object value;
    private final String pointer;

    private Detail(HostCalls.HostException owner, Object value, String pointer) {
      this.owner = owner;
      this.value = value;
      this.pointer = pointer;
    }

    /**
     * The place is the root where there is no detail, and not known where it is empty: an endpoint's
     * throw without one has an empty one at the root, and a thrown empty one is at {@code /detail}.
     */
    static Detail of(HostCalls.HostException owner, Object value) {
      if (value == null) return new Detail(owner, null, "");
      if (value instanceof Map && ((Map<?, ?>) value).isEmpty()) return new Detail(owner, value, null);
      return new Detail(owner, value instanceof Integer ? value : held(value), "/detail");
    }

    /** The value in the classes AIC holds it in: a script can ask for them, and a refusal names them. */
    private static Object held(Object value) {
      if (value instanceof Integer) return Long.valueOf(((Integer) value).longValue());
      if (value instanceof Map) {
        Map<Object, Object> map = new HashMap<Object, Object>();
        for (Map.Entry<?, ?> entry : ((Map<?, ?>) value).entrySet()) map.put(entry.getKey(), held(entry.getValue()));
        return map;
      }
      if (value instanceof List) {
        List<Object> list = new ArrayList<Object>();
        for (Object item : (List<?>) value) list.add(held(item));
        return list;
      }
      return value;
    }

    Object value() { return value; }

    EmulationFailure unmeasured(String member) { return owner.unmeasured("e.javaException.getDetail(): " + member); }

    private RuntimeException refused(String message) {
      if (pointer == null) throw unmeasured("a refusal in an empty detail, whose place is not known");
      HostCalls.HostException refusal = owner.jsonValueException((pointer.isEmpty() ? "/" : pointer) + ": " + message);
      return IdmThrown.HostFailure.of(new WrappedException(refusal), refusal, ScriptRuntime.getTopCallScope(Context.getCurrentContext()));
    }

    private <T> T as(Class<T> type) {
      if (value == null || type.isInstance(value)) return type.cast(value);
      throw refused("Expecting a " + type.getName() + " but got " + value.getClass().getName());
    }

    private Detail child(String key, Object member) {
      if (key.indexOf('/') >= 0 || key.indexOf('~') >= 0) throw unmeasured("a key with a / or a ~");
      return new Detail(owner, member, pointer == null ? null : pointer + "/" + key);
    }

    /** Null where the key names no index: only digits do, leading zeros included. */
    private Integer index(String key) {
      if (!key.matches("[0-9]+")) return null;
      try {
        return Integer.valueOf(key);
      } catch (NumberFormatException e) {
        throw unmeasured("an index above the largest int");
      }
    }

    public Detail get(String key) {
      if (key == null) throw unmeasured("get(null)");
      if (value instanceof List && index(key) != null) return get(index(key).intValue());
      return child(key, value instanceof Map ? ((Map<?, ?>) value).get(key) : null);
    }

    public Detail get(int index) {
      if (index < 0) throw refused("List index out of range: " + index);
      return child(String.valueOf(index), value instanceof List && index < ((List<?>) value).size() ? ((List<?>) value).get(index) : null);
    }

    public Object getObject() { return value; }
    public String asString() { return as(String.class); }
    public Boolean asBoolean() { return as(Boolean.class); }
    public Number asNumber() { return as(Number.class); }
    public Integer asInteger() { Number number = asNumber(); return number == null ? null : Integer.valueOf(number.intValue()); }
    public Long asLong() { Number number = asNumber(); return number == null ? null : Long.valueOf(number.longValue()); }
    public Double asDouble() { Number number = asNumber(); return number == null ? null : Double.valueOf(number.doubleValue()); }
    public List<?> asList() { return as(List.class); }
    public Map<?, ?> asMap() { return as(Map.class); }

    public boolean isNull() { return value == null; }
    public boolean isNotNull() { return value != null; }
    public boolean isMap() { return value instanceof Map; }
    public boolean isList() { return value instanceof List; }
    public boolean isString() { return value instanceof String; }
    public boolean isNumber() { return value instanceof Number; }
    public boolean isBoolean() { return value instanceof Boolean; }

    public boolean isDefined(String key) {
      if (key == null) throw unmeasured("isDefined(null)");
      if (value instanceof List) return index(key) != null && index(key).intValue() < ((List<?>) value).size();
      if (!(value instanceof Map) || !((Map<?, ?>) value).containsKey(key)) return false;
      if (((Map<?, ?>) value).get(key) == null) throw unmeasured("isDefined of a member that is null");
      return true;
    }

    public int size() { return value instanceof Map ? ((Map<?, ?>) value).size() : value instanceof List ? ((List<?>) value).size() : 0; }

    public Set<?> keys() {
      if (value instanceof Map) return ((Map<?, ?>) value).keySet();
      Map<String, Object> found = new LinkedHashMap<String, Object>();
      for (int i = 0; i < size(); i++) found.put(String.valueOf(i), null);
      return Collections.unmodifiableSet(found.keySet());
    }

    @Override public String toString() { return print(value); }

    /** The one-line form, for the spellings a capture shows. */
    private String print(Object one) {
      List<String> parts = new ArrayList<String>();
      if (one instanceof Map) {
        for (Map.Entry<?, ?> entry : ((Map<?, ?>) one).entrySet()) parts.add(print(entry.getKey()) + ": " + print(entry.getValue()));
        return "{ " + String.join(", ", parts) + " }";
      }
      if (one instanceof List) {
        for (Object item : (List<?>) one) parts.add(print(item));
        return "[ " + String.join(", ", parts) + " ]";
      }
      if (one instanceof String) {
        String text = (String) one;
        for (int i = 0; i < text.length(); i++) {
          char c = text.charAt(i);
          if (c < 0x20 || c > 0x7e || c == '"' || c == '\\') throw unmeasured("the string form of a string needing an escape");
        }
        return '"' + text + '"';
      }
      if (one instanceof Number) {
        double number = Math.abs(((Number) one).doubleValue());
        if (number > 1e15 || number != Math.rint(number) && (number < 1e-3 || number >= 1e7)) throw unmeasured("the string form of a number this large or small");
        return number == Math.rint(number) ? Long.toString(((Number) one).longValue()) : one.toString();
      }
      return String.valueOf(one);
    }
  }
}
